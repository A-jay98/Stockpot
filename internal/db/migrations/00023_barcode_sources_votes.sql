-- More barcode sources and votes. barcode_info and barcode_lookup record
-- which database answered (provider: off, obf, opff, opf, upcitemdb).
-- Cached misses are dropped so the new sources get a try.
-- barcode_vote: one row per household and GTIN, the product the household
-- linked it to (any path: link, capture commit, "which one is this?").
-- Global and not synced: Admin → Capture tallies agreement per code so
-- codes can later become defaults.

-- +goose Up
ALTER TABLE barcode_info ADD COLUMN provider text;
UPDATE barcode_info SET provider = 'off' WHERE status = 'found';
DELETE FROM barcode_info WHERE status = 'not_found';
ALTER TABLE barcode_lookup ADD COLUMN provider text;

CREATE TABLE barcode_vote (
    code          text        NOT NULL CHECK (code ~ '^[0-9]{14}$'),
    household_id  uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    user_id       uuid        REFERENCES app_user (id) ON DELETE SET NULL,
    product_id    uuid        NOT NULL,
    name          text        NOT NULL,
    brand         text,
    ingredient_id uuid        REFERENCES ingredient (id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (code, household_id)
);
CREATE INDEX barcode_vote_updated ON barcode_vote (updated_at DESC);

-- Links made before votes existed count as votes.
INSERT INTO barcode_vote (code, household_id, product_id, name, brand, ingredient_id, created_at, updated_at)
SELECT b.code, b.household_id, p.id, p.name, p.brand, p.ingredient_id, b.created_at, b.updated_at
FROM product_barcode b JOIN product p ON p.id = b.product_id AND p.deleted_at IS NULL
WHERE b.deleted_at IS NULL AND b.code ~ '^[0-9]{14}$'
ON CONFLICT DO NOTHING;

-- +goose Down
DROP TABLE barcode_vote;
ALTER TABLE barcode_lookup DROP COLUMN provider;
ALTER TABLE barcode_info DROP COLUMN provider;
