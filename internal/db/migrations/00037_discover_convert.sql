-- Discover recipes in Stockpot's own format. A background job has an LLM
-- read each source recipe once and fill in what the source leaves out.
--
-- * servings, total_minutes: estimates (sources rarely say).
-- * conv_lines, conv_steps: `lines` and `steps` cleaned up, same order and
--   count; used instead of them once converted_at is set.
-- * convert_attempts: unusable answers so far; the job gives up after a few
--   and the recipe stays as the source has it.
--
-- A refresh that changes the source recipe clears them all.

-- +goose Up
ALTER TABLE discover_recipe
    ADD COLUMN servings         int CHECK (servings BETWEEN 1 AND 100),
    ADD COLUMN total_minutes    int CHECK (total_minutes BETWEEN 1 AND 10000),
    ADD COLUMN conv_lines       jsonb,
    ADD COLUMN conv_steps       jsonb,
    ADD COLUMN converted_at     timestamptz,
    ADD COLUMN convert_attempts int NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE discover_recipe
    DROP COLUMN servings,
    DROP COLUMN total_minutes,
    DROP COLUMN conv_lines,
    DROP COLUMN conv_steps,
    DROP COLUMN converted_at,
    DROP COLUMN convert_attempts;
