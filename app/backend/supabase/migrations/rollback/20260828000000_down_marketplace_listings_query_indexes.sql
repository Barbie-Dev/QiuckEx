-- Rollback for: 20260828000000_marketplace_listings_query_indexes.sql
SET lock_timeout = '5s';

DROP INDEX IF EXISTS username_marketplace_active_created_idx;
DROP INDEX IF EXISTS username_marketplace_active_price_idx;
