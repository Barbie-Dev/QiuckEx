-- Rollback for: 20260825000000_create_branch_deployments_table.sql
SET lock_timeout = '5s';

DROP INDEX IF EXISTS idx_branch_deployments_pr;
DROP INDEX IF EXISTS idx_branch_deployments_branch;
DROP INDEX IF EXISTS uq_branch_deployments_branch_commit;
DROP TABLE IF EXISTS branch_deployments CASCADE;
