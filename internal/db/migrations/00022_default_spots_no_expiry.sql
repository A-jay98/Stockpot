-- Default storage spots and items that don't expire.
--
-- * category/ingredient.default_location_kind: where things usually go
--   ("rice goes in the pantry"). Put-away walks product → ingredient (self,
--   then ancestors) → category, after the user's own last choice.
-- * location_pref: each user's last put-away spot per product. Synced.
-- * stock_item.expiry_kind 'none': the item doesn't expire (detergent).
-- * shelf_life key "no_expiry" (1 = doesn't expire, 0 = does): resolved
--   through the same chain as the day keys. Household goods and personal care
--   don't expire by default.

-- +goose Up
ALTER TABLE category
    ADD COLUMN default_location_kind text CHECK (default_location_kind IN ('fridge', 'freezer', 'pantry', 'other'));
ALTER TABLE ingredient
    ADD COLUMN default_location_kind text CHECK (default_location_kind IN ('fridge', 'freezer', 'pantry', 'other'));

UPDATE category c SET default_location_kind = v.kind
FROM (VALUES
    ('produce-fruit', 'fridge'),
    ('produce-veg', 'fridge'),
    ('herbs', 'fridge'),
    ('dairy-eggs', 'fridge'),
    ('meat', 'fridge'),
    ('seafood', 'fridge'),
    ('deli', 'fridge'),
    ('bakery', 'pantry'),
    ('pantry', 'pantry'),
    ('baking', 'pantry'),
    ('spices-condiments', 'pantry'),
    ('oils-sauces', 'pantry'),
    ('frozen', 'freezer'),
    ('snacks-sweets', 'pantry'),
    ('drinks', 'pantry'),
    ('leftovers', 'fridge'),
    ('household', 'other'),
    ('personal-care', 'other')
) AS v (slug, kind)
WHERE c.slug = v.slug AND c.household_id IS NULL;

ALTER TABLE stock_item DROP CONSTRAINT stock_item_expiry_kind_check;
ALTER TABLE stock_item ADD CONSTRAINT stock_item_expiry_kind_check
    CHECK (expiry_kind IN ('use_by', 'best_before', 'estimated', 'none'));

INSERT INTO food_rule (category_id, shelf_life)
SELECT id, '{"no_expiry":1}'::jsonb FROM category WHERE slug IN ('household', 'personal-care') AND household_id IS NULL
ON CONFLICT DO NOTHING;

CREATE TABLE location_pref (
    id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    household_id uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    rev          bigint      NOT NULL DEFAULT 0,
    deleted_at   timestamptz,
    user_id      uuid        NOT NULL,
    product_id   uuid        NOT NULL REFERENCES product (id),
    location_id  uuid        NOT NULL REFERENCES location (id)
);
CREATE UNIQUE INDEX location_pref_key ON location_pref (household_id, user_id, product_id);
CREATE INDEX location_pref_hh_rev ON location_pref (household_id, rev);
CREATE TRIGGER location_pref_rev BEFORE INSERT OR UPDATE ON location_pref FOR EACH ROW EXECUTE FUNCTION set_rev_and_updated_at();
CREATE TRIGGER location_pref_notify_ins AFTER INSERT ON location_pref REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION sync_notify();
CREATE TRIGGER location_pref_notify_upd AFTER UPDATE ON location_pref REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION sync_notify();

-- +goose Down
DROP TABLE location_pref;
DELETE FROM food_rule WHERE household_id IS NULL AND shelf_life = '{"no_expiry":1}'::jsonb
    AND category_id IN (SELECT id FROM category WHERE slug IN ('household', 'personal-care') AND household_id IS NULL);
UPDATE stock_item SET expiry_kind = NULL WHERE expiry_kind = 'none';
ALTER TABLE stock_item DROP CONSTRAINT stock_item_expiry_kind_check;
ALTER TABLE stock_item ADD CONSTRAINT stock_item_expiry_kind_check
    CHECK (expiry_kind IN ('use_by', 'best_before', 'estimated'));
ALTER TABLE ingredient DROP COLUMN default_location_kind;
ALTER TABLE category DROP COLUMN default_location_kind;
