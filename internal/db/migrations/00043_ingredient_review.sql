-- What the LLM said about an ingredient it added, for the admin's review list.
-- Beside ingredient, not on it: ingredient is synced to phones, this isn't.

-- +goose Up
CREATE TABLE ingredient_review (
    ingredient_id uuid PRIMARY KEY REFERENCES ingredient (id) ON DELETE CASCADE,
    -- What somebody typed that led to it.
    typed         text NOT NULL,
    -- general: any household might buy it; niche: a local, homemade or one-family thing.
    scope         text CHECK (scope IN ('general', 'niche')),
    -- Language of the typed name (ISO 639-1); NULL when unknown.
    lang          text
);

-- +goose Down
DROP TABLE ingredient_review;
