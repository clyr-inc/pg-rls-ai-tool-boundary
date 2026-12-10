import pg from 'pg';

const { Pool } = pg;

export const PG_HOST = process.env.PGHOST || '127.0.0.1';
export const PG_PORT = Number(process.env.PGPORT || 55499);
export const PG_DATABASE = process.env.PGDATABASE || 'clyr_rls_verify';

export const ROLE_CREDENTIALS = {
  postgres: { user: 'postgres', password: process.env.PGPASSWORD || 'postgres' },
  app_owner: { user: 'app_owner', password: 'app_owner_pw' },
  ai_shared_reader: { user: 'ai_shared_reader', password: 'ai_shared_pw' },
  ai_rls_agent: { user: 'ai_rls_agent', password: 'ai_rls_pw' },
  human_approver: { user: 'human_approver', password: 'human_approver_pw' },
};

export function createRolePool(roleName, max = 16) {
  const cred = ROLE_CREDENTIALS[roleName];
  if (!cred) throw new Error(`Unknown role: ${roleName}`);
  return new Pool({
    host: PG_HOST,
    port: PG_PORT,
    database: PG_DATABASE,
    user: cred.user,
    password: cred.password,
    max,
    idleTimeoutMillis: 10000,
  });
}

/**
 * Executes a callback inside a transaction with SET LOCAL app.current_dept_id,
 * guaranteeing the context cannot leak when the pooled connection is reused.
 */
export async function withDeptContext(pool, deptId, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config($1, $2, true)', ['app.current_dept_id', deptId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
