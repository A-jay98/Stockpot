-- Public API (docs/architecture-public-api.md §4). Additive only.
--
-- * api_access: one row per app someone connected with Pocket ID, or per
--   static key. Not synced. Ended oauth rows stay, because they are what
--   keeps the app out; ended or expired keys are swept.
-- * applied_command.result: what a public API write answered, for replays:
--   {"request": <hash>, "result": <answer>}.
-- * shopping_item.added_via: the name of the app or key that added the item.

-- +goose Up
CREATE TABLE api_access (
    id           uuid        PRIMARY KEY,
    kind         text        NOT NULL CHECK (kind IN ('oauth', 'key')),
    user_id      uuid        NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
    -- The only household it can use.
    household_id uuid        REFERENCES household (id) ON DELETE SET NULL,
    name         text        NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    -- key: what it may do. oauth: every scope seen so far, for display only.
    scopes       text[]      NOT NULL DEFAULT '{}',
    client_id    text,
    -- SHA-256 of the key; the key itself is never stored.
    token_hash   bytea       UNIQUE,
    expires_at   timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    -- Disconnected or revoked, and by whom. No FK: the id outlives the user.
    ended_at     timestamptz,
    ended_by     uuid,
    CONSTRAINT api_access_columns CHECK (
        (kind = 'oauth' AND client_id IS NOT NULL AND token_hash IS NULL AND expires_at IS NULL)
        OR (kind = 'key' AND client_id IS NULL AND token_hash IS NOT NULL AND expires_at IS NOT NULL)
    ),
    CONSTRAINT api_access_ended CHECK ((ended_at IS NULL) = (ended_by IS NULL))
);
CREATE UNIQUE INDEX api_access_client ON api_access (user_id, client_id) WHERE kind = 'oauth';
CREATE INDEX api_access_user ON api_access (user_id);
CREATE INDEX api_access_household ON api_access (household_id);

ALTER TABLE applied_command ADD COLUMN result jsonb;
ALTER TABLE shopping_item ADD COLUMN added_via text;
-- The app or key a request used. No FK: the trail outlives the key.
ALTER TABLE access_log ADD COLUMN api_access_id uuid;
ALTER TABLE audit_event ADD COLUMN api_access_id uuid;

-- +goose Down
ALTER TABLE audit_event DROP COLUMN api_access_id;
ALTER TABLE access_log DROP COLUMN api_access_id;
ALTER TABLE shopping_item DROP COLUMN added_via;
ALTER TABLE applied_command DROP COLUMN result;
DROP TABLE api_access;
