-- Rollback for: 20260824000000_create_outbox_table.sql
SET lock_timeout = '5s';

REVOKE ALL ON FUNCTION public.claim_username_with_outbox(text, text, text, jsonb) FROM authenticated;
REVOKE ALL ON FUNCTION public.claim_username_with_outbox(text, text, text, jsonb) FROM service_role;

DROP FUNCTION IF EXISTS public.claim_username_with_outbox(text, text, text, jsonb);
DROP INDEX IF EXISTS public.outbox_event_id_idx;
DROP INDEX IF EXISTS public.outbox_dispatch_idx;
DROP TABLE IF EXISTS public.outbox CASCADE;
