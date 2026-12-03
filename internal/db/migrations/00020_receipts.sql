-- Receipt reading (M3, architecture-m3 §6). Not synced.
--
-- capture_log: each step of each receipt read (OCR, LLM read, match) with
-- the prompt sent, the raw reply and the OCR text, for Admin → Capture.
-- Pruned with retention.capture_log_days.
--
-- receipt_alias: which product a printed receipt line is, learned when the
-- user adds the line. store_id NULL is the any-store entry, so a line seen
-- at one store helps at another of the same chain or an unknown store.

-- +goose Up
CREATE TABLE capture_log (
    id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at  timestamptz NOT NULL DEFAULT now(),
    capture_id  uuid        NOT NULL REFERENCES capture (id) ON DELETE CASCADE,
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
CREATE INDEX capture_log_capture ON capture_log (capture_id, id);
CREATE INDEX capture_log_created ON capture_log (created_at);

CREATE TABLE receipt_alias (
    id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    store_id     uuid        REFERENCES store (id) ON DELETE CASCADE,
    key          text        NOT NULL,
    product_id   uuid        NOT NULL REFERENCES product (id) ON DELETE CASCADE,
    hits         int         NOT NULL DEFAULT 1,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX receipt_alias_key ON receipt_alias (household_id, coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), key);

-- +goose Down
DROP TABLE receipt_alias;
DROP TABLE capture_log;
