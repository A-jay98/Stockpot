-- AI recipe ideas live a day, not a week, unless saved. Ideas made before
-- this change get the same lifetime, so the next sweep clears the stale ones
-- (the rev trigger syncs the shorter expiry, and the kitchen tab hides them).

-- +goose Up
UPDATE recipe SET idea_expires_at = created_at + interval '1 day'
WHERE source_kind = 'idea' AND NOT saved AND deleted_at IS NULL
  AND idea_expires_at > created_at + interval '1 day';

-- +goose Down
SELECT 1;
