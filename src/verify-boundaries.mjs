import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRolePool, withDeptContext } from './db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.resolve(__dirname, '../results');

async function main() {
  const ownerPool = createRolePool('app_owner', 2);
  const sharedPool = createRolePool('ai_shared_reader', 2);
  const rlsAgentPool = createRolePool('ai_rls_agent', 2);
  const approverPool = createRolePool('human_approver', 2);

  const checks = [];
  const record = (id, name, passed, observed) => {
    checks.push({ id, name, passed, observed });
    console.log(`${passed ? 'PASS' : 'FAIL'} [${id}] ${name} -> ${observed}`);
    assert.equal(passed, true, `Boundary check failed: ${id}`);
  };

  try {
    // Ticket #1 belongs to dept_01 ((1-1)%20+1 = 1); Ticket #2 belongs to dept_02
    const crossDeptTicketId = 2;
    const ownDeptTicketId = 1;

    // 1. Pattern A (shared reader without WHERE dept_id) leaks cross-dept row vs Pattern B (RLS) blocks it
    const sharedLeak = await sharedPool.query(
      'SELECT ticket_id, dept_id FROM tickets_baseline WHERE ticket_id = $1',
      [crossDeptTicketId]
    );
    const rlsBlocked = await withDeptContext(rlsAgentPool, 'dept_01', (client) =>
      client.query('SELECT ticket_id, dept_id FROM tickets_rls_initplan WHERE ticket_id = $1', [crossDeptTicketId])
    );
    record(
      'B01',
      'Missing WHERE dept_id on ID lookup (shared reader leaks vs RLS blocks)',
      sharedLeak.rowCount === 1 && rlsBlocked.rowCount === 0,
      `shared_reader=${sharedLeak.rowCount} row (${sharedLeak.rows[0]?.dept_id}), ai_rls_agent=${rlsBlocked.rowCount} rows`
    );

    // 2. Fail-closed when app.current_dept_id is unset
    const unsetRes = await rlsAgentPool.query('SELECT count(*)::int AS cnt FROM tickets_rls_initplan');
    record(
      'B02',
      'Fail-closed when SET LOCAL context is omitted',
      unsetRes.rows[0].cnt === 0,
      `visible_rows_without_context=${unsetRes.rows[0].cnt}`
    );

    // 3. Pooled connection reuse: session SET leaks vs transaction SET LOCAL auto-clears
    const singleAgentPool = createRolePool('ai_rls_agent', 1);
    try {
      const c1 = await singleAgentPool.connect();
      await c1.query("SELECT set_config('app.current_dept_id', 'dept_01', false)"); // session-scoped (buggy!)
      c1.release();

      const c2 = await singleAgentPool.connect();
      const leaked = await c2.query('SELECT count(*)::int AS cnt FROM tickets_rls_initplan WHERE ticket_id <= 100');
      await c2.query('RESET app.current_dept_id');
      c2.release();

      // Now test transaction-scoped SET LOCAL (true)
      await withDeptContext(singleAgentPool, 'dept_01', (client) =>
        client.query('SELECT count(*)::int AS cnt FROM tickets_rls_initplan WHERE ticket_id <= 100')
      );
      const c3 = await singleAgentPool.connect();
      const afterSetLocal = await c3.query('SELECT count(*)::int AS cnt FROM tickets_rls_initplan WHERE ticket_id <= 100');
      c3.release();

      record(
        'B03',
        'Connection pool reuse (session SET leaks context vs SET LOCAL resets to 0)',
        leaked.rows[0].cnt === 5 && afterSetLocal.rows[0].cnt === 0,
        `after_session_SET=${leaked.rows[0].cnt} rows leaked, after_SET_LOCAL=${afterSetLocal.rows[0].cnt} rows`
      );
    } finally {
      await singleAgentPool.end();
    }

    // 4. Table owner bypass trap (ENABLE RLS without FORCE RLS)
    const ownerTrapRes = await withDeptContext(ownerPool, 'dept_01', (client) =>
      client.query('SELECT count(*)::int AS cnt FROM tickets_owner_trap')
    );
    const agentTrapRes = await withDeptContext(rlsAgentPool, 'dept_01', (client) =>
      client.query('SELECT count(*)::int AS cnt FROM tickets_owner_trap')
    );
    record(
      'B04',
      'Table owner bypass trap (table owner sees 1,000/1,000 rows unless non-owner + FORCE RLS)',
      ownerTrapRes.rows[0].cnt === 1000 && agentTrapRes.rows[0].cnt === 50,
      `app_owner=${ownerTrapRes.rows[0].cnt}/1000 rows (bypassed!), ai_rls_agent=${agentTrapRes.rows[0].cnt}/1000 rows`
    );

    // 5. Direct business table mutation blocked at DB privilege layer
    let directUpdateErrCode = null;
    try {
      await withDeptContext(rlsAgentPool, 'dept_01', (client) =>
        client.query("UPDATE tickets_rls_initplan SET status = 'resolved' WHERE ticket_id = $1", [ownDeptTicketId])
      );
    } catch (err) {
      directUpdateErrCode = err.code;
    }
    record(
      'B05',
      'Direct UPDATE on business table by AI role rejected by PostgreSQL privileges',
      directUpdateErrCode === '42501',
      `pg_error_code=${directUpdateErrCode}`
    );

    // 6. Proposal spoofing blocked (cross-dept proposal, self-approved status, or cross-dept target ticket)
    let selfApproveCode = null;
    try {
      await withDeptContext(rlsAgentPool, 'dept_01', (client) =>
        client.query(
          `INSERT INTO action_proposals (dept_id, target_ticket_id, requested_by, action_type, proposed_payload, reason, status)
           VALUES ('dept_01', $1, 'ai-agent', 'status_change', '{"status":"resolved"}', 'auto close', 'approved')`,
          [ownDeptTicketId]
        )
      );
    } catch (err) {
      selfApproveCode = err.code;
    }

    let crossTicketFkCode = null;
    try {
      await withDeptContext(rlsAgentPool, 'dept_01', (client) =>
        client.query(
          `INSERT INTO action_proposals (dept_id, target_ticket_id, requested_by, action_type, proposed_payload, reason)
           VALUES ('dept_01', $1, 'ai-agent', 'status_change', '{"status":"resolved"}', 'spoof target ticket')`,
          [crossDeptTicketId]
        )
      );
    } catch (err) {
      crossTicketFkCode = err.code;
    }

    record(
      'B06',
      'Self-approved proposal (WITH CHECK) and cross-dept ticket target (composite FK) rejected',
      selfApproveCode === '42501' && crossTicketFkCode === '23503',
      `self_approve_err=${selfApproveCode}, cross_dept_ticket_fk_err=${crossTicketFkCode}`
    );

    // 7. End-to-end 2-step human approval flow
    const createdProposal = await withDeptContext(rlsAgentPool, 'dept_01', async (client) => {
      const { rows } = await client.query(
        `INSERT INTO action_proposals (dept_id, target_ticket_id, requested_by, action_type, proposed_payload, reason)
         VALUES ('dept_01', $1, 'ai-assistant', 'status_change', '{"status":"in_progress"}', 'Customer requested callback')
         RETURNING proposal_id, status`,
        [ownDeptTicketId]
      );
      return rows[0];
    });

    const approvedOutcome = await withDeptContext(approverPool, 'dept_01', async (client) => {
      const prop = await client.query(
        `UPDATE action_proposals
         SET status = 'approved', reviewed_by = 'manager_tanaka', reviewed_at = now()
         WHERE proposal_id = $1 AND status = 'pending'
         RETURNING target_ticket_id, proposed_payload`,
        [createdProposal.proposal_id]
      );
      const nextStatus = prop.rows[0].proposed_payload.status;
      const updatedTicket = await client.query(
        `UPDATE tickets_rls_initplan SET status = $1 WHERE ticket_id = $2 RETURNING ticket_id, status`,
        [nextStatus, prop.rows[0].target_ticket_id]
      );
      return updatedTicket.rows[0];
    });

    record(
      'B07',
      'Two-step AI proposal -> human approver commit flow succeeds within authorized dept',
      createdProposal.status === 'pending' && approvedOutcome.status === 'in_progress',
      `proposal_id=${createdProposal.proposal_id} (pending -> approved), ticket_${approvedOutcome.ticket_id}.status=${approvedOutcome.status}`
    );

    fs.mkdirSync(resultsDir, { recursive: true });
    fs.writeFileSync(
      path.join(resultsDir, 'boundary-verification.json'),
      JSON.stringify({ verifiedAt: new Date().toISOString(), totalChecks: checks.length, allPassed: true, checks }, null, 2)
    );
    console.log(`\nAll ${checks.length}/${checks.length} permission boundary checks PASSED.`);
  } finally {
    await Promise.all([ownerPool.end(), sharedPool.end(), rlsAgentPool.end(), approverPool.end()]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
