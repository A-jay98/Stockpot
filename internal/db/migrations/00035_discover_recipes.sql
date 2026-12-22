-- Discover: a few new recipes a week from free recipe sources, picked per
-- household to suit its kitchen.
--
-- * discover_recipe: our copy of a source's recipes, shared by every
--   household and refreshed weekly. `lines` holds [{raw, ingredient_id?}].
--   cover_blob is set once a photo has been stored (when first picked).
-- * discover_pick: what a household was offered, and when it was dismissed.
--   A recipe is offered to a household once.
-- * discover_source: how the last refresh of a source went.
--
-- None of it is synced: Discover is read over REST. Saving a recipe makes an
-- ordinary one with recipe.create.

-- +goose Up
CREATE TABLE discover_recipe (
    id         uuid        PRIMARY KEY,
    source     text        NOT NULL,
    source_id  text        NOT NULL,
    title      text        NOT NULL,
    category   text        NOT NULL DEFAULT '',
    area       text        NOT NULL DEFAULT '',
    tags       text[]      NOT NULL DEFAULT '{}',
    lines      jsonb       NOT NULL,
    steps      jsonb       NOT NULL,
    page_url   text        NOT NULL,
    origin_url text,
    image_url  text,
    cover_blob text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source, source_id)
);

CREATE TABLE discover_pick (
    household_id uuid        NOT NULL REFERENCES household (id) ON DELETE CASCADE,
    recipe_id    uuid        NOT NULL REFERENCES discover_recipe (id) ON DELETE CASCADE,
    picked_at    timestamptz NOT NULL DEFAULT now(),
    dismissed_at timestamptz,
    PRIMARY KEY (household_id, recipe_id)
);
CREATE INDEX discover_pick_recent ON discover_pick (household_id, picked_at DESC);

CREATE TABLE discover_source (
    source       text        PRIMARY KEY,
    refreshed_at timestamptz,
    checked_at   timestamptz NOT NULL,
    error        text
);

-- +goose Down
DROP TABLE discover_source;
DROP TABLE discover_pick;
DROP TABLE discover_recipe;
