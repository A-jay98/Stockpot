-- Saving a receipt records its prices without touching the kitchen: a line
-- kept only for its price is "recorded", one that changed the kitchen or the
-- list is "added" (what undo takes back).

-- +goose Up
ALTER TABLE capture_line DROP CONSTRAINT capture_line_state_check;
ALTER TABLE capture_line ADD CONSTRAINT capture_line_state_check
    CHECK (state IN ('proposed', 'needs_you', 'skipped', 'added', 'recorded'));

-- +goose Down
UPDATE capture_line SET state = 'skipped' WHERE state = 'recorded';
ALTER TABLE capture_line DROP CONSTRAINT capture_line_state_check;
ALTER TABLE capture_line ADD CONSTRAINT capture_line_state_check
    CHECK (state IN ('proposed', 'needs_you', 'skipped', 'added'));
