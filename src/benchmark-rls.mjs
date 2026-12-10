import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRolePool, withDeptContext } from './db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.resolve(__dirname, '../results');

function percentile(sortedMs, p) {
  const idx = Math.min(sortedMs.length - 1, Math.floor((p / 100) * sortedMs.length));
  return Number(sortedMs[idx].toFixed(2));
}

async function measureSerial(iterations, fn) {
  // Warmup
  for (let i = 0; i < 30; i++) await fn(i);
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn(i);
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    iterations,
    avgMs: Number(avg.toFixed(2)),
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
  };
}

async function measureConcurrent(concurrency, totalRequests, fn) {
  // Warmup
  await Promise.all(Array.from({ length: concurrency }, (_, i) => fn(i)));
  let cursor = 0;
  const t0 = performance.now();
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= totalRequests) break;
      await fn(idx);
    }
  });
  await Promise.all(workers);
  const elapsedSec = (performance.now() - t0) / 1000;
  return {
    concurrency,
    totalRequests,
    reqPerSec: Math.round(totalRequests / elapsedSec),
  };
}

async function main() {
  const CONCURRENCY = 16;
  const sharedPool = createRolePool('ai_shared_reader', CONCURRENCY);
  const rlsPool = createRolePool('ai_rls_agent', CONCURRENCY);
  const pgPool = createRolePool('postgres', 2);

  try {
    const metaRes = await pgPool.query(`
      SELECT
        version() AS pg_version,
        (SELECT count(*)::int FROM tickets_rls_initplan) AS total_rows,
        pg_size_pretty(pg_total_relation_size('tickets_rls_initplan')) AS total_relation_size
    `);

    // Pre-warm shared buffers across all 3 1M-row tables
    console.log('Warming PostgreSQL shared buffers across 1,000,000-row tables...');
    await pgPool.query('SELECT count(*) FROM tickets_baseline');
    await pgPool.query('SELECT count(*) FROM tickets_rls_initplan');
    await pgPool.query('SELECT count(*) FROM tickets_rls_volatile');

    // Capture EXPLAIN (ANALYZE, BUFFERS) plans for Recent-20 query
    const planBaseline = await sharedPool.query(
      "EXPLAIN (ANALYZE, BUFFERS) SELECT ticket_id, status, amount_yen, created_at FROM tickets_baseline WHERE dept_id = 'dept_01' AND status = 'open' ORDER BY created_at DESC LIMIT 20"
    );
    const planInitPlan = await withDeptContext(rlsPool, 'dept_01', (client) =>
      client.query(
        "EXPLAIN (ANALYZE, BUFFERS) SELECT ticket_id, status, amount_yen, created_at FROM tickets_rls_initplan WHERE status = 'open' ORDER BY created_at DESC LIMIT 20"
      )
    );
    const planVolatile = await withDeptContext(rlsPool, 'dept_01', (client) =>
      client.query(
        "EXPLAIN (ANALYZE, BUFFERS) SELECT ticket_id, status, amount_yen, created_at FROM tickets_rls_volatile WHERE status = 'open' ORDER BY created_at DESC LIMIT 20"
      )
    );

    console.log('\n--- EXPLAIN ANALYZE: InitPlan RLS ---');
    console.log(planInitPlan.rows.map((r) => r['QUERY PLAN']).join('\n'));
    console.log('\n--- EXPLAIN ANALYZE: Volatile Function RLS (Trap) ---');
    console.log(planVolatile.rows.map((r) => r['QUERY PLAN']).join('\n'));

    const deptFor = (i) => `dept_${String((i % 20) + 1).padStart(2, '0')}`;
    const ticketFor = (i) => ((i % 50000) * 20) + (i % 20) + 1;

    console.log('\nRunning Query 1: Recent 20 open tickets per department (1,000,000 total rows)...');
    const q1 = {
      query: '部門内の最新オープン案件20件取得 (ORDER BY created_at DESC LIMIT 20)',
      baseline_app_where: {
        serial: await measureSerial(300, (i) =>
          sharedPool.query(
            "SELECT ticket_id, status, amount_yen, created_at FROM tickets_baseline WHERE dept_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 20",
            [deptFor(i)]
          )
        ),
        concurrent16: await measureConcurrent(CONCURRENCY, 2000, (i) =>
          sharedPool.query(
            "SELECT ticket_id, status, amount_yen, created_at FROM tickets_baseline WHERE dept_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 20",
            [deptFor(i)]
          )
        ),
      },
      rls_initplan_set_local: {
        serial: await measureSerial(300, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              "SELECT ticket_id, status, amount_yen, created_at FROM tickets_rls_initplan WHERE status = 'open' ORDER BY created_at DESC LIMIT 20"
            )
          )
        ),
        concurrent16: await measureConcurrent(CONCURRENCY, 2000, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              "SELECT ticket_id, status, amount_yen, created_at FROM tickets_rls_initplan WHERE status = 'open' ORDER BY created_at DESC LIMIT 20"
            )
          )
        ),
      },
      rls_volatile_fn_trap: {
        serial: await measureSerial(40, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              "SELECT ticket_id, status, amount_yen, created_at FROM tickets_rls_volatile WHERE status = 'open' ORDER BY created_at DESC LIMIT 20"
            )
          )
        ),
        concurrent16: await measureConcurrent(CONCURRENCY, 160, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              "SELECT ticket_id, status, amount_yen, created_at FROM tickets_rls_volatile WHERE status = 'open' ORDER BY created_at DESC LIMIT 20"
            )
          )
        ),
      },
    };

    console.log('Running Query 2: Primary-key single ticket lookup (WHERE ticket_id = $1)...');
    const q2 = {
      query: '案件ID指定の単一レコード参照 (WHERE ticket_id = $1)',
      baseline_app_where: {
        serial: await measureSerial(300, (i) =>
          sharedPool.query(
            'SELECT ticket_id, dept_id, status, amount_yen, summary FROM tickets_baseline WHERE ticket_id = $1 AND dept_id = $2',
            [ticketFor(i), deptFor(i)]
          )
        ),
        concurrent16: await measureConcurrent(CONCURRENCY, 2000, (i) =>
          sharedPool.query(
            'SELECT ticket_id, dept_id, status, amount_yen, summary FROM tickets_baseline WHERE ticket_id = $1 AND dept_id = $2',
            [ticketFor(i), deptFor(i)]
          )
        ),
      },
      rls_initplan_set_local: {
        serial: await measureSerial(300, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              'SELECT ticket_id, dept_id, status, amount_yen, summary FROM tickets_rls_initplan WHERE ticket_id = $1',
              [ticketFor(i)]
            )
          )
        ),
        concurrent16: await measureConcurrent(CONCURRENCY, 2000, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              'SELECT ticket_id, dept_id, status, amount_yen, summary FROM tickets_rls_initplan WHERE ticket_id = $1',
              [ticketFor(i)]
            )
          )
        ),
      },
    };

    console.log('Running Query 3: Department aggregation across 50,000 rows (GROUP BY status)...');
    const q3 = {
      query: '部門内5万件のステータス別件数・金額集計 (GROUP BY status)',
      baseline_app_where: {
        serial: await measureSerial(100, (i) =>
          sharedPool.query(
            'SELECT status, count(*)::int AS cnt, sum(amount_yen)::bigint AS total_yen FROM tickets_baseline WHERE dept_id = $1 GROUP BY status',
            [deptFor(i)]
          )
        ),
        concurrent16: await measureConcurrent(CONCURRENCY, 400, (i) =>
          sharedPool.query(
            'SELECT status, count(*)::int AS cnt, sum(amount_yen)::bigint AS total_yen FROM tickets_baseline WHERE dept_id = $1 GROUP BY status',
            [deptFor(i)]
          )
        ),
      },
      rls_initplan_set_local: {
        serial: await measureSerial(100, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              'SELECT status, count(*)::int AS cnt, sum(amount_yen)::bigint AS total_yen FROM tickets_rls_initplan GROUP BY status'
            )
          )
        ),
        concurrent16: await measureConcurrent(CONCURRENCY, 400, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              'SELECT status, count(*)::int AS cnt, sum(amount_yen)::bigint AS total_yen FROM tickets_rls_initplan GROUP BY status'
            )
          )
        ),
      },
      rls_volatile_fn_trap: {
        serial: await measureSerial(30, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              'SELECT status, count(*)::int AS cnt, sum(amount_yen)::bigint AS total_yen FROM tickets_rls_volatile GROUP BY status'
            )
          )
        ),
        concurrent16: await measureConcurrent(CONCURRENCY, 120, (i) =>
          withDeptContext(rlsPool, deptFor(i), (client) =>
            client.query(
              'SELECT status, count(*)::int AS cnt, sum(amount_yen)::bigint AS total_yen FROM tickets_rls_volatile GROUP BY status'
            )
          )
        ),
      },
    };

    const summary = {
      measuredAt: new Date().toISOString(),
      environment: {
        hostArch: `${os.platform()}-${os.arch()}`,
        cpuModel: os.cpus()[0]?.model || 'Apple Silicon',
        cpuCores: os.cpus().length,
        nodeVersion: process.version,
        pgVersion: metaRes.rows[0].pg_version,
        datasetRows: metaRes.rows[0].total_rows,
        departments: 20,
        rowsPerDepartment: 50000,
        tablePlusIndexSize: metaRes.rows[0].total_relation_size,
        poolConcurrency: CONCURRENCY,
      },
      plans: {
        baseline: planBaseline.rows.map((r) => r['QUERY PLAN']),
        rlsInitPlan: planInitPlan.rows.map((r) => r['QUERY PLAN']),
        rlsVolatileTrap: planVolatile.rows.map((r) => r['QUERY PLAN']),
      },
      benchmarks: {
        recent20OpenTickets: q1,
        singleTicketById: q2,
        departmentSummary50k: q3,
      },
    };

    fs.mkdirSync(resultsDir, { recursive: true });
    fs.writeFileSync(path.join(resultsDir, 'latest-benchmark.json'), JSON.stringify(summary, null, 2));

    console.log('\n=== BENCHMARK SUMMARY ===');
    console.log(JSON.stringify(summary.benchmarks, null, 2));
  } finally {
    await Promise.all([sharedPool.end(), rlsPool.end(), pgPool.end()]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
