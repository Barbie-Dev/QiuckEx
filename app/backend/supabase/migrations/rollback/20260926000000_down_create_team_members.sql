-- Rollback for: 20260926000000_create_team_members.sql
SET lock_timeout = '5s';

DROP INDEX IF EXISTS public.team_members_organization_email_idx;
DROP INDEX IF EXISTS public.team_members_organization_idx;
DROP TABLE IF EXISTS public.team_members CASCADE;
