-- Public recipes: a household shares a recipe with every Stockpot user.
--
-- * recipe_public: one row per published recipe (not synced; read live over
--   REST, so the listing always shows the owner's current version).
-- * recipe.copied_from: the public recipe a copy was added from. No foreign
--   key: the source lives in another household and may be unpublished or
--   deleted; the copy is independent either way.

-- +goose Up
CREATE TABLE recipe_public (
    recipe_id    uuid        PRIMARY KEY REFERENCES recipe (id) ON DELETE CASCADE,
    household_id uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    published_by uuid        REFERENCES app_user (id) ON DELETE SET NULL,
    published_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recipe_public_published ON recipe_public (published_at DESC);

ALTER TABLE recipe ADD COLUMN copied_from uuid;
CREATE INDEX recipe_copied_from ON recipe (copied_from) WHERE copied_from IS NOT NULL;

-- +goose Down
DROP INDEX recipe_copied_from;
ALTER TABLE recipe DROP COLUMN copied_from;
DROP TABLE recipe_public;
