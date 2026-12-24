-- Rollback for: 20260830000000_create_reconciliation_runs.sql
SET lock_timeout = '5s';

DROP INDEX IF EXISTS idx_reconciliation_runs_run_id;
DROP INDEX IF EXISTS idx_reconciliation_runs_status_started_at;
DROP INDEX IF EXISTS idx_reconciliation_runs_started_at;
DROP TABLE IF EXISTS reconciliation_runs CASCADE;
