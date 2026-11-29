-- Fast capture and shopping mode (M3, architecture-m3 §3). Additive only.
-- Every synced table and column M3 needs is created here, so wave-2 feature
-- threads add only non-synced tables and never touch the sync table list or
-- Dexie.

-- +goose Up

CREATE TABLE capture (
    id           uuid        PRIMARY KEY,
    household_id uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    rev          bigint      NOT NULL DEFAULT 0,
    deleted_at   timestamptz,
    kind         text        NOT NULL CHECK (kind IN ('receipt', 'text', 'voice', 'barcode')),
    status       text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'reading', 'matching', 'review', 'committed', 'failed', 'needs_input', 'waiting_quota', 'cancelled')),
    blob_refs    text[]      NOT NULL DEFAULT '{}',
    input_text   text,
    store_id     uuid        REFERENCES store (id),
    store_text   text,
    purchased_at timestamptz,
    -- {lines, matched, needs_you, skipped, total_cents?, gone?, kept?}
    summary      jsonb       NOT NULL DEFAULT '{}',
    error        jsonb,
    attempts     int         NOT NULL DEFAULT 0,
    created_by   uuid,
    committed_at timestamptz,
    committed_by uuid,
    undone_at    timestamptz
);
CREATE INDEX capture_status ON capture (household_id, status) WHERE deleted_at IS NULL;

CREATE TABLE capture_line (
    id               uuid        PRIMARY KEY,
    household_id     uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    rev              bigint      NOT NULL DEFAULT 0,
    deleted_at       timestamptz,
    capture_id       uuid        NOT NULL REFERENCES capture (id),
    n                int         NOT NULL,
    raw              text        NOT NULL DEFAULT '',
    name             text,
    qty              numeric,
    unit             text,
    count            int         NOT NULL DEFAULT 1 CHECK (count BETWEEN 1 AND 100),
    price_cents      int,
    kind             text        NOT NULL DEFAULT 'food' CHECK (kind IN ('food', 'not_food', 'unclear')),
    product_id       uuid        REFERENCES product (id),
    ingredient_id    uuid        REFERENCES ingredient (id),
    match_source     text        NOT NULL DEFAULT 'none' CHECK (match_source IN ('memory', 'barcode', 'rule', 'llm', 'user', 'none')),
    match_confidence real,
    location_id      uuid        REFERENCES location (id),
    expires_on       date,
    expiry_kind      text        CHECK (expiry_kind IN ('use_by', 'best_before')),
    amount_kind      text        NOT NULL DEFAULT 'exact' CHECK (amount_kind IN ('exact', 'portions', 'level')),
    -- {parts int, location_id, amounts?: [decimal string]}
    split            jsonb,
    state            text        NOT NULL DEFAULT 'proposed' CHECK (state IN ('proposed', 'needs_you', 'skipped', 'added')),
    stock_item_ids   uuid[]      NOT NULL DEFAULT '{}',
    shopping_item_id uuid        REFERENCES shopping_item (id),
    barcode          text
);
CREATE INDEX capture_line_capture ON capture_line (capture_id, n);

CREATE TABLE shopping_trip (
    id           uuid        PRIMARY KEY,
    household_id uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    rev          bigint      NOT NULL DEFAULT 0,
    deleted_at   timestamptz,
    store_id     uuid        REFERENCES store (id),
    list_id      uuid        REFERENCES shopping_list (id),
    user_id      uuid        NOT NULL,
    started_at   timestamptz NOT NULL DEFAULT now(),
    finished_at  timestamptz
);
-- One open trip per user.
CREATE UNIQUE INDEX shopping_trip_open ON shopping_trip (household_id, user_id) WHERE finished_at IS NULL AND deleted_at IS NULL;

CREATE TABLE store_category_order (
    id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    rev          bigint      NOT NULL DEFAULT 0,
    deleted_at   timestamptz,
    store_id     uuid        NOT NULL REFERENCES store (id),
    category_id  uuid        NOT NULL REFERENCES category (id),
    position     real        NOT NULL
);
CREATE UNIQUE INDEX store_category_order_key ON store_category_order (store_id, category_id) WHERE deleted_at IS NULL;

ALTER TABLE stock_item ADD COLUMN capture_line_id uuid REFERENCES capture_line (id);
ALTER TABLE stock_event ADD COLUMN capture_id uuid REFERENCES capture (id);
ALTER TABLE shopping_item ADD COLUMN trip_id uuid REFERENCES shopping_trip (id);
ALTER TABLE shopping_item ADD COLUMN expires_on date;
ALTER TABLE product ADD COLUMN image_blob text;

-- Not synced: purchases a capture recorded, so undo can take them back.
ALTER TABLE purchase ADD COLUMN capture_line_id uuid REFERENCES capture_line (id);
CREATE UNIQUE INDEX purchase_capture_line ON purchase (capture_line_id) WHERE capture_line_id IS NOT NULL;

-- +goose StatementBegin
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['capture', 'capture_line', 'shopping_trip', 'store_category_order']
    LOOP
        EXECUTE format('CREATE INDEX %I ON %I (household_id, rev)', t || '_hh_rev', t);
        EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_rev_and_updated_at()', t || '_rev', t);
        EXECUTE format('CREATE TRIGGER %I AFTER INSERT ON %I REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION sync_notify()', t || '_notify_ins', t);
        EXECUTE format('CREATE TRIGGER %I AFTER UPDATE ON %I REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION sync_notify()', t || '_notify_upd', t);
    END LOOP;
END
$$;
-- +goose StatementEnd

-- +goose Down
DROP INDEX purchase_capture_line;
ALTER TABLE purchase DROP COLUMN capture_line_id;
ALTER TABLE product DROP COLUMN image_blob;
ALTER TABLE shopping_item DROP COLUMN expires_on, DROP COLUMN trip_id;
ALTER TABLE stock_event DROP COLUMN capture_id;
ALTER TABLE stock_item DROP COLUMN capture_line_id;
DROP TABLE store_category_order, shopping_trip, capture_line, capture;
