-- PostgreSQL 16 verification schema for AI Agent / MCP DB permission boundaries
-- Reproducible setup: 4 distinct DB roles, 1,000,000-row benchmark tables, and human-approval queue

DROP TABLE IF EXISTS action_proposals CASCADE;
DROP TABLE IF EXISTS tickets_rls_volatile CASCADE;
DROP TABLE IF EXISTS tickets_rls_initplan CASCADE;
DROP TABLE IF EXISTS tickets_owner_trap CASCADE;
DROP TABLE IF EXISTS tickets_baseline CASCADE;
DROP FUNCTION IF EXISTS get_current_dept_volatile() CASCADE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_owner') THEN
    CREATE ROLE app_owner LOGIN PASSWORD 'app_owner_pw' NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_shared_reader') THEN
    CREATE ROLE ai_shared_reader LOGIN PASSWORD 'ai_shared_pw' NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_rls_agent') THEN
    CREATE ROLE ai_rls_agent LOGIN PASSWORD 'ai_rls_pw' NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'human_approver') THEN
    CREATE ROLE human_approver LOGIN PASSWORD 'human_approver_pw' NOBYPASSRLS;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE clyr_rls_verify TO app_owner, ai_shared_reader, ai_rls_agent, human_approver;
GRANT USAGE, CREATE ON SCHEMA public TO app_owner;
GRANT USAGE ON SCHEMA public TO ai_shared_reader, ai_rls_agent, human_approver;

-- 1. Baseline 1,000,000-row table (no RLS; relies on application/tool WHERE clause)
CREATE TABLE tickets_baseline (
  ticket_id bigint PRIMARY KEY,
  dept_id text NOT NULL,
  customer_id integer NOT NULL,
  status text NOT NULL,
  amount_yen integer NOT NULL,
  summary text NOT NULL,
  created_at timestamptz NOT NULL
);
ALTER TABLE tickets_baseline OWNER TO app_owner;

-- Populate 1,000,000 deterministic synthetic business tickets across 20 departments (50,000 rows/dept)
INSERT INTO tickets_baseline (ticket_id, dept_id, customer_id, status, amount_yen, summary, created_at)
SELECT
  g AS ticket_id,
  'dept_' || lpad((((g - 1) % 20) + 1)::text, 2, '0') AS dept_id,
  ((g - 1) % 50000) + 1 AS customer_id,
  CASE
    WHEN g % 20 < 3 THEN 'open'
    WHEN g % 20 < 7 THEN 'in_progress'
    ELSE 'resolved'
  END AS status,
  ((g * 37) % 500 + 1) * 1000 AS amount_yen,
  'Ticket #' || g || ' regarding contract and billing inquiry' AS summary,
  timestamptz '2026-01-01 00:00:00+09' + (g * interval '15 seconds') AS created_at
FROM generate_series(1, 1000000) AS g;

CREATE INDEX idx_tickets_baseline_dept_status_created
  ON tickets_baseline (dept_id, status, created_at DESC);

-- 2. Pitfall #1 demonstration table: owned by app_owner with ENABLE RLS but WITHOUT FORCE RLS
CREATE TABLE tickets_owner_trap AS
SELECT * FROM tickets_baseline WHERE ticket_id <= 1000;
ALTER TABLE tickets_owner_trap ADD PRIMARY KEY (ticket_id);
ALTER TABLE tickets_owner_trap OWNER TO app_owner;
ALTER TABLE tickets_owner_trap ENABLE ROW LEVEL SECURITY;

CREATE POLICY owner_trap_policy ON tickets_owner_trap
  FOR SELECT
  USING (dept_id = (SELECT current_setting('app.current_dept_id', true)));

-- 3. Recommended RLS 1,000,000-row table: InitPlan-cached (SELECT current_setting(...)) + FORCE RLS
CREATE TABLE tickets_rls_initplan (LIKE tickets_baseline INCLUDING DEFAULTS);
ALTER TABLE tickets_rls_initplan OWNER TO app_owner;

INSERT INTO tickets_rls_initplan SELECT * FROM tickets_baseline;

ALTER TABLE tickets_rls_initplan ADD PRIMARY KEY (ticket_id);
ALTER TABLE tickets_rls_initplan ADD CONSTRAINT uq_tickets_rls_initplan_id_dept UNIQUE (ticket_id, dept_id);
CREATE INDEX idx_tickets_rls_initplan_dept_status_created
  ON tickets_rls_initplan (dept_id, status, created_at DESC);

ALTER TABLE tickets_rls_initplan ENABLE ROW LEVEL SECURITY;
ALTER TABLE tickets_rls_initplan FORCE ROW LEVEL SECURITY;

CREATE POLICY dept_isolation_select_initplan ON tickets_rls_initplan
  FOR SELECT
  TO ai_rls_agent, human_approver
  USING (dept_id = (SELECT current_setting('app.current_dept_id', true)));

CREATE POLICY dept_isolation_update_approver ON tickets_rls_initplan
  FOR UPDATE
  TO human_approver
  USING (dept_id = (SELECT current_setting('app.current_dept_id', true)))
  WITH CHECK (dept_id = (SELECT current_setting('app.current_dept_id', true)));

-- 4. Pitfall #2 demonstration 1,000,000-row table: PL/pgSQL helper function omitting STABLE (defaults to VOLATILE)
CREATE OR REPLACE FUNCTION get_current_dept_volatile()
RETURNS text
LANGUAGE plpgsql
-- Intentionally omitting STABLE: PL/pgSQL (or SECURITY DEFINER) helper functions cannot be inlined,
-- and PostgreSQL defaults functions to VOLATILE, preventing Index Cond pushdown!
AS $$
BEGIN
  RETURN current_setting('app.current_dept_id', true);
END;
$$;

CREATE TABLE tickets_rls_volatile (LIKE tickets_baseline INCLUDING DEFAULTS);
ALTER TABLE tickets_rls_volatile OWNER TO app_owner;

INSERT INTO tickets_rls_volatile SELECT * FROM tickets_baseline;

ALTER TABLE tickets_rls_volatile ADD PRIMARY KEY (ticket_id);
CREATE INDEX idx_tickets_rls_volatile_dept_status_created
  ON tickets_rls_volatile (dept_id, status, created_at DESC);

ALTER TABLE tickets_rls_volatile ENABLE ROW LEVEL SECURITY;
ALTER TABLE tickets_rls_volatile FORCE ROW LEVEL SECURITY;

CREATE POLICY dept_isolation_select_volatile ON tickets_rls_volatile
  FOR SELECT
  TO ai_rls_agent
  USING (dept_id = get_current_dept_volatile());

-- 5. Human-in-the-loop approval queue table for write operations proposed by AI tools
CREATE TABLE action_proposals (
  proposal_id bigserial PRIMARY KEY,
  dept_id text NOT NULL,
  target_ticket_id bigint NOT NULL,
  requested_by text NOT NULL,
  action_type text NOT NULL CHECK (action_type IN ('status_change', 'refund_request', 'priority_escalation')),
  proposed_payload jsonb NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_proposal_ticket_same_dept
    FOREIGN KEY (target_ticket_id, dept_id)
    REFERENCES tickets_rls_initplan (ticket_id, dept_id)
);
ALTER TABLE action_proposals OWNER TO app_owner;

CREATE INDEX idx_action_proposals_dept_status ON action_proposals (dept_id, status, created_at DESC);

ALTER TABLE action_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE action_proposals FORCE ROW LEVEL SECURITY;

CREATE POLICY ai_select_own_dept_proposals ON action_proposals
  FOR SELECT
  TO ai_rls_agent, human_approver
  USING (dept_id = (SELECT current_setting('app.current_dept_id', true)));

CREATE POLICY ai_insert_pending_only ON action_proposals
  FOR INSERT
  TO ai_rls_agent
  WITH CHECK (
    dept_id = (SELECT current_setting('app.current_dept_id', true))
    AND status = 'pending'
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
  );

CREATE POLICY human_approve_own_dept_proposals ON action_proposals
  FOR UPDATE
  TO human_approver
  USING (dept_id = (SELECT current_setting('app.current_dept_id', true)))
  WITH CHECK (dept_id = (SELECT current_setting('app.current_dept_id', true)));

-- Explicit least-privilege grants
GRANT SELECT ON tickets_baseline TO ai_shared_reader;
GRANT SELECT ON tickets_owner_trap TO ai_rls_agent;
CREATE POLICY owner_trap_agent_policy ON tickets_owner_trap
  FOR SELECT
  TO ai_rls_agent
  USING (dept_id = (SELECT current_setting('app.current_dept_id', true)));

-- Notice: ai_rls_agent gets ZERO INSERT/UPDATE/DELETE privileges on business tables
GRANT SELECT ON tickets_rls_initplan TO ai_rls_agent;
GRANT SELECT ON tickets_rls_volatile TO ai_rls_agent;
GRANT SELECT, INSERT ON action_proposals TO ai_rls_agent;
GRANT USAGE, SELECT ON SEQUENCE action_proposals_proposal_id_seq TO ai_rls_agent;

-- human_approver can update proposals and apply approved updates within its authorized department
GRANT SELECT, UPDATE ON tickets_rls_initplan TO human_approver;
GRANT SELECT, UPDATE ON action_proposals TO human_approver;
