-- Instagram rate limits: count how often an import waited for Instagram to
-- stop answering 429, so it gives up (caption only, or asks for the text)
-- after a few backoffs instead of waiting forever.

-- +goose Up
ALTER TABLE recipe_import_detail ADD COLUMN reel_waits int NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE recipe_import_detail DROP COLUMN reel_waits;
