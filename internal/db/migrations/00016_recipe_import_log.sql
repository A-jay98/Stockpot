-- Recipe import log: each step of each import attempt (reel download,
-- transcription, frames, LLM parse and translate) with the prompt sent and
-- the raw reply, for Admin → Recipes. Not synced; pruned with the fetch log
-- (retention.recipe_fetch_days). recipe_import_detail.frame_refs holds the
-- reel frames stored for the vision model (NULL: not read yet).

-- +goose Up
CREATE TABLE recipe_import_log (
    id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at  timestamptz NOT NULL DEFAULT now(),
    import_id   uuid        NOT NULL REFERENCES recipe_import (id) ON DELETE CASCADE,
    attempt     int         NOT NULL DEFAULT 0,
    step        text        NOT NULL,
    outcome     text        NOT NULL CHECK (outcome IN ('ok', 'skipped', 'error')),
    detail      text,
    provider    text,
    model       text,
    latency_ms  int,
    cached      boolean     NOT NULL DEFAULT false,
    request     text,
    response    text
);
CREATE INDEX recipe_import_log_import ON recipe_import_log (import_id, id);
CREATE INDEX recipe_import_log_created ON recipe_import_log (created_at);

ALTER TABLE recipe_import_detail ADD COLUMN frame_refs text[];

-- Installs that saved llm.providers before transcription existed have a
-- Groq entry without transcription_model, so reels were never transcribed.
UPDATE setting SET value = (
        SELECT jsonb_agg(CASE
            WHEN p->>'base_url' LIKE 'https://api.groq.com/%' AND coalesce(p->>'transcription_model', '') = ''
            THEN p || '{"transcription_model": "whisper-large-v3-turbo"}'::jsonb
            ELSE p END ORDER BY n)
        FROM jsonb_array_elements(value) WITH ORDINALITY AS t (p, n)),
    updated_at = now()
WHERE key = 'llm.providers' AND household_id IS NULL AND jsonb_typeof(value) = 'array' AND jsonb_array_length(value) > 0;

-- +goose Down
ALTER TABLE recipe_import_detail DROP COLUMN frame_refs;
DROP TABLE recipe_import_log;
