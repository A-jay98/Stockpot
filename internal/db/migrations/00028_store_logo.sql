-- Logos for stores the app doesn't know (storelogo job).
--
-- * region: where the phone was when the store was added (its IANA time
--   zone, "America/Toronto"), a hint for finding the right chain.
-- * logo_state: NULL = not looked for yet; 'pending' = a logo was found and
--   waits for the user; 'accepted' / 'rejected' = the user's answer; 'none' =
--   nothing found, or a built-in brand logo covers it.
-- * logo_blob: the found logo (a household blob, PNG on white), logo_aspect
--   its width ÷ height, logo_source where it came from ("Wikipedia", a site).
-- * logo_checked_at: the last look, so failed looks wait a day.

-- +goose Up
ALTER TABLE store
    ADD COLUMN region          text,
    ADD COLUMN logo_state      text CHECK (logo_state IN ('pending', 'accepted', 'rejected', 'none')),
    ADD COLUMN logo_blob       text,
    ADD COLUMN logo_aspect     real,
    ADD COLUMN logo_source     text,
    ADD COLUMN logo_checked_at timestamptz;
CREATE INDEX store_logo_todo ON store (logo_checked_at NULLS FIRST) WHERE logo_state IS NULL AND deleted_at IS NULL;

-- +goose Down
DROP INDEX store_logo_todo;
ALTER TABLE store
    DROP COLUMN logo_checked_at,
    DROP COLUMN logo_source,
    DROP COLUMN logo_aspect,
    DROP COLUMN logo_blob,
    DROP COLUMN logo_state,
    DROP COLUMN region;
