-- Quick add (m3-4): a typed "half a bottle of olive oil" or "almost out of
-- rice" is a rough (level) amount that doesn't start full. NULL = full, as
-- before. Synced with capture_line.

-- +goose Up
ALTER TABLE capture_line
    ADD COLUMN level text CHECK (level IN ('full', 'most', 'half', 'low', 'almost_out'));

-- +goose Down
ALTER TABLE capture_line DROP COLUMN level;
