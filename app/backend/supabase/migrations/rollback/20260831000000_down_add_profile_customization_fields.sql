-- Rollback for: 20260831000000_add_profile_customization_fields.sql
SET lock_timeout = '5s';

ALTER TABLE usernames DROP CONSTRAINT IF EXISTS usernames_primary_color_format_chk;

ALTER TABLE usernames DROP COLUMN IF EXISTS github_handle;
ALTER TABLE usernames DROP COLUMN IF EXISTS discord_handle;
ALTER TABLE usernames DROP COLUMN IF EXISTS twitter_handle;
ALTER TABLE usernames DROP COLUMN IF EXISTS bio;
ALTER TABLE usernames DROP COLUMN IF EXISTS avatar_url;
ALTER TABLE usernames DROP COLUMN IF EXISTS primary_color;
