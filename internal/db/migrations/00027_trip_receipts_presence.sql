-- Finish trip, receipt review and shopping presence (architecture-ux-aplus §8).

-- +goose Up

-- A receipt snapped for a shopping trip is reconciled against what was ticked
-- in it: lines that match a ticked item update that item's stock instead of
-- adding new stock (capture_line.shopping_item_id names the item).
ALTER TABLE capture ADD COLUMN trip_id uuid REFERENCES shopping_trip (id);

-- "Show when I'm shopping": a member's opt-in, off by default. Each trip
-- carries it (synced), so other members see only trips that are shared.
ALTER TABLE membership ADD COLUMN share_shopping_presence boolean NOT NULL DEFAULT false;
ALTER TABLE shopping_trip ADD COLUMN shared boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE shopping_trip DROP COLUMN shared;
ALTER TABLE membership DROP COLUMN share_shopping_presence;
ALTER TABLE capture DROP COLUMN trip_id;
