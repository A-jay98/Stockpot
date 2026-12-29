-- LLM log: what was asked and answered, for Admin → LLM log. One row per
-- request a feature made, including the ones no provider took (llm_call
-- only meters attempts and keeps no text). Pruned by retention.llm_log_days.

-- +goose Up
CREATE TABLE llm_log (
    id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    time         timestamptz NOT NULL,
    feature      text        NOT NULL,
    -- The question in plain words, e.g. the product names to match.
    ask          text        NOT NULL,
    status       text        NOT NULL CHECK (status IN ('ok', 'bad_output', 'unavailable', 'deferred', 'cancelled', 'error')),
    -- status is not ok, or the feature noted that it could not use the reply.
    problem      boolean     NOT NULL,
    provider     text,
    model        text,
    cached       boolean     NOT NULL DEFAULT false,
    background   boolean     NOT NULL DEFAULT false,
    user_id      uuid,
    household_id uuid,
    request_id   text,
    latency_ms   integer     NOT NULL DEFAULT 0,
    tokens_in    integer     NOT NULL DEFAULT 0,
    tokens_out   integer     NOT NULL DEFAULT 0,
    error        text,
    -- The reply the feature got: a JSON document or text.
    reply        text,
    -- What the feature did with the reply: [{ok, text}].
    notes        jsonb       NOT NULL DEFAULT '[]',
    -- Refs used in the reply, by the name they stand for: {"i1": "Milk"}.
    names        jsonb       NOT NULL DEFAULT '{}',
    -- Providers tried or skipped, in order, without their bodies.
    attempts     jsonb       NOT NULL DEFAULT '[]',
    -- The whole request: messages, schema, limits.
    request      jsonb       NOT NULL,
    -- Per attempt: the exact HTTP request and response bodies.
    raw          jsonb       NOT NULL DEFAULT '[]'
);
CREATE INDEX llm_log_time ON llm_log (time);
CREATE INDEX llm_log_feature ON llm_log (feature, id);

-- +goose Down
DROP TABLE llm_log;
