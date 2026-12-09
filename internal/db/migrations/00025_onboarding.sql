-- Per-user onboarding: which tour / tips each user has seen and the newest
-- "What's new" entry they have read. No row means a brand-new user. The web
-- registry (web/src/features/onboarding/registry.ts) owns the ids; see
-- docs/onboarding.md.

-- +goose Up
CREATE TABLE user_onboarding (
    user_id        uuid        PRIMARY KEY REFERENCES app_user (id) ON DELETE CASCADE,
    -- {"welcome": 1, "tip.shopping.scan": 1, ...}: id -> version seen.
    seen           jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(seen) = 'object'),
    -- Id of the newest What's new entry read; ids sort by date ("2026-12-09-tour").
    whats_new_seen text        NOT NULL DEFAULT '',
    -- Tips added on or before this day are skipped: the user already knew
    -- those features. Empty for users who joined with the tour.
    known_until    text        NOT NULL DEFAULT '',
    updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Everyone already using the app has met the features the first tour and
-- tips cover; they get What's new instead.
INSERT INTO user_onboarding (user_id, seen, known_until)
SELECT id, '{"welcome": 1}', '2026-12-09' FROM app_user WHERE status IN ('active', 'disabled');

-- +goose Down
DROP TABLE user_onboarding;
