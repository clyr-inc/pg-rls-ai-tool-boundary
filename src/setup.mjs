import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRolePool } from './db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sqlPath = path.resolve(__dirname, '../sql/01_schema_and_roles.sql');

async function main() {
  const pool = createRolePool('postgres', 2);
  try {
    console.log('Connecting to PostgreSQL and building 1,000,000-row verification dataset...');
    const t0 = performance.now();
    const sql = fs.readFileSync(sqlPath, 'utf8');
    await pool.query(sql);

    console.log('Running VACUUM ANALYZE on benchmark tables...');
    await pool.query('VACUUM ANALYZE tickets_baseline');
    await pool.query('VACUUM ANALYZE tickets_rls_initplan');
    await pool.query('VACUUM ANALYZE tickets_rls_volatile');
    await pool.query('VACUUM ANALYZE tickets_owner_trap');
    await pool.query('VACUUM ANALYZE action_proposals');

    const { rows } = await pool.query(`
      SELECT
        version() AS pg_version,
        (SELECT count(*)::int FROM tickets_baseline) AS baseline_rows,
        (SELECT count(*)::int FROM tickets_rls_initplan) AS initplan_rows,
        (SELECT count(*)::int FROM tickets_rls_volatile) AS volatile_rows,
        pg_size_pretty(pg_total_relation_size('tickets_rls_initplan')) AS table_plus_index_size
    `);
    const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
    console.log(`Setup completed in ${elapsedSec}s:`, rows[0]);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
