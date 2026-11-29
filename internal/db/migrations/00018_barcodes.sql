-- Barcode lookups (m3-2). barcode_info is a global cache of Open Food Facts
-- answers keyed by GTIN-14 (not household data: OFF is public), including
-- misses (not_found, retried after 30 days) and errors (retried after an
-- hour). barcode_lookup logs every lookup for Admin → Capture (hit rate);
-- pruned after retention.barcode_lookup_days. Neither table is synced:
-- households learn codes through product_barcode.

-- +goose Up
CREATE TABLE barcode_info (
    code          text        PRIMARY KEY CHECK (code ~ '^[0-9]{14}$'),
    status        text        NOT NULL CHECK (status IN ('found', 'not_found', 'error')),
    name          text,
    brand         text,
    quantity_text text,
    qty           numeric,
    unit          text,
    categories    text[]      NOT NULL DEFAULT '{}',
    image_url     text,
    image_ref     text,
    -- the image could not be stored; retried a day later, not on every scan
    image_failed_at timestamptz,
    off_payload   jsonb,
    error         text,
    fetched_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE barcode_lookup (
    id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at   timestamptz NOT NULL DEFAULT now(),
    household_id uuid        REFERENCES household (id) ON DELETE CASCADE,
    code         text        NOT NULL,
    source       text        NOT NULL CHECK (source IN ('memory', 'cache', 'off', 'none')),
    status       text        NOT NULL CHECK (status IN ('found', 'not_found', 'error', 'skipped')),
    ms           int         NOT NULL DEFAULT 0
);
CREATE INDEX barcode_lookup_created ON barcode_lookup (created_at);

-- +goose Down
DROP TABLE barcode_lookup, barcode_info;
