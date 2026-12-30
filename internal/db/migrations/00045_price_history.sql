-- An item's price history, read from saved receipts. A receipt line keeps what
-- was printed; paid_cents is the user's correction of what was really paid for
-- the line. price_state: 'ok' confirms a price that looks misread, 'out' leaves
-- it out of the history. Products of one ingredient compare with each other
-- unless price_apart.

-- +goose Up
ALTER TABLE capture_line
    ADD COLUMN paid_cents  int,
    ADD COLUMN price_state text CHECK (price_state IN ('ok', 'out'));
ALTER TABLE product ADD COLUMN price_apart boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE product DROP COLUMN price_apart;
ALTER TABLE capture_line
    DROP COLUMN price_state,
    DROP COLUMN paid_cents;
