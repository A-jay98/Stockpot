-- Where each shopping-list item came from (architecture-ux-aplus §3): who added
-- it and why, so the List can say "Sam · 1h", "for Shakshuka", "ran out Tue"
-- or "Low in kitchen".

-- +goose Up
ALTER TABLE shopping_item
    -- The member who added it; set by the server from the session. NULL for
    -- items added before this column or by jobs. No FK, like checked_by: a
    -- removed member's items keep the id and the client shows no name.
    ADD COLUMN added_by        uuid,
    ADD COLUMN origin          text NOT NULL DEFAULT 'manual'
        CHECK (origin IN ('manual', 'recipe', 'low', 'out', 'staple', 'capture')),
    -- The stock item that ran low or out (origin low/out). Stock rows are
    -- soft-deleted, so the link survives the item being used up.
    ADD COLUMN origin_stock_id uuid REFERENCES stock_item (id) ON DELETE SET NULL;

-- Existing recipe items ("Missing to list") already say where they came from.
UPDATE shopping_item SET origin = 'recipe' WHERE recipe_id IS NOT NULL;

-- +goose Down
ALTER TABLE shopping_item DROP COLUMN origin_stock_id, DROP COLUMN origin, DROP COLUMN added_by;
