-- Meal planning (architecture-meal-planning §3). Every table and column the
-- feature needs is here, so later pieces add no migration. Additive, apart
-- from two constraints it loosens (cook_session.recipe_id, item origin).

-- +goose Up

-- A remembered typed meal. The id is uuidv5(household id, "meal:" + key of the
-- name), computed by the client, so two offline phones make the same row.
CREATE TABLE meal (
    id           uuid        PRIMARY KEY,
    household_id uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    rev          bigint      NOT NULL DEFAULT 0,
    deleted_at   timestamptz,
    name         text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    recipe_id    uuid        REFERENCES recipe (id),
    -- [{id, name, ingredient_id?, product_id?}]
    key_items    jsonb       NOT NULL DEFAULT '[]'
);

-- One thing in one slot. No unique constraint on the slot: two offline phones
-- can fill it, and both entries are kept.
CREATE TABLE plan_entry (
    id            uuid        PRIMARY KEY,
    household_id  uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    rev           bigint      NOT NULL DEFAULT 0,
    deleted_at    timestamptz,
    date          date        NOT NULL,
    slot          text        NOT NULL CHECK (slot IN ('breakfast', 'lunch', 'dinner')),
    kind          text        NOT NULL CHECK (kind IN ('cook', 'note')),
    title         text        NOT NULL,
    meal_id       uuid        REFERENCES meal (id),
    recipe_id     uuid        REFERENCES recipe (id),
    note_kind     text        CHECK (note_kind IN ('eating_out', 'takeaway', 'freezer', 'leftovers_eaten')),
    stock_item_id uuid        REFERENCES stock_item (id) ON DELETE SET NULL,
    span          int         NOT NULL DEFAULT 1 CHECK (span BETWEEN 1 AND 4),
    leftover_slot text        CHECK (leftover_slot IN ('lunch', 'dinner')),
    people        int         NOT NULL CHECK (people BETWEEN 1 AND 12),
    -- key item id -> "have" | "need"
    key_state     jsonb       NOT NULL DEFAULT '{}',
    declined_keys text[]      NOT NULL DEFAULT '{}',
    created_by    uuid,
    CHECK (CASE kind
               WHEN 'cook' THEN num_nonnulls(meal_id, recipe_id) = 1 AND note_kind IS NULL
               ELSE num_nonnulls(meal_id, recipe_id) = 0 AND note_kind IS NOT NULL
           END)
);
CREATE INDEX plan_entry_date ON plan_entry (household_id, date);

-- One row per household, id = household_id. A missing row means the defaults.
CREATE TABLE plan_pref (
    id                  uuid        PRIMARY KEY,
    household_id        uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    rev                 bigint      NOT NULL DEFAULT 0,
    deleted_at          timestamptz,
    people              int         NOT NULL DEFAULT 2 CHECK (people BETWEEN 1 AND 12),
    dinner_span         int         NOT NULL DEFAULT 2 CHECK (dinner_span BETWEEN 1 AND 4),
    weekday_max_minutes int         DEFAULT 45 CHECK (weekday_max_minutes BETWEEN 5 AND 600),
    CHECK (id = household_id)
);

ALTER TABLE cook_session
    ALTER COLUMN recipe_id DROP NOT NULL,
    ADD COLUMN meal_id       uuid REFERENCES meal (id),
    ADD COLUMN plan_entry_id uuid REFERENCES plan_entry (id),
    ADD CONSTRAINT cook_session_subject CHECK (recipe_id IS NOT NULL OR meal_id IS NOT NULL);

-- Leftovers of a meal without a recipe: one product per meal.
ALTER TABLE product ADD COLUMN meal_id uuid REFERENCES meal (id);
CREATE UNIQUE INDEX product_meal_leftover ON product (household_id, meal_id) WHERE meal_id IS NOT NULL AND deleted_at IS NULL;

ALTER TABLE shopping_item
    DROP CONSTRAINT shopping_item_origin_check,
    ADD CONSTRAINT shopping_item_origin_check
        CHECK (origin IN ('manual', 'recipe', 'low', 'out', 'staple', 'capture', 'plan')),
    ADD COLUMN plan_key       text,
    ADD COLUMN plan_entry_ids uuid[]  NOT NULL DEFAULT '{}',
    ADD COLUMN plan_managed   boolean NOT NULL DEFAULT false;

ALTER TABLE recipe_import ADD COLUMN meal_id uuid REFERENCES meal (id);

-- NULL means on.
ALTER TABLE notification_pref ADD COLUMN thaw_alerts boolean;

-- +goose StatementBegin
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['meal', 'plan_entry', 'plan_pref']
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
ALTER TABLE notification_pref DROP COLUMN thaw_alerts;
ALTER TABLE recipe_import DROP COLUMN meal_id;
UPDATE shopping_item SET origin = 'manual' WHERE origin = 'plan';
ALTER TABLE shopping_item
    DROP COLUMN plan_key, DROP COLUMN plan_entry_ids, DROP COLUMN plan_managed,
    DROP CONSTRAINT shopping_item_origin_check,
    ADD CONSTRAINT shopping_item_origin_check
        CHECK (origin IN ('manual', 'recipe', 'low', 'out', 'staple', 'capture'));
ALTER TABLE product DROP COLUMN meal_id;
DELETE FROM cook_session WHERE recipe_id IS NULL;
ALTER TABLE cook_session
    DROP CONSTRAINT cook_session_subject,
    DROP COLUMN meal_id, DROP COLUMN plan_entry_id,
    ALTER COLUMN recipe_id SET NOT NULL;
DROP TABLE plan_pref, plan_entry, meal;
