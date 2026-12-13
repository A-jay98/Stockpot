-- Running-low alerts: once per low episode, and a per-user off switch.
--
-- * notification_pref.low_alerts: NULL follows the default (on), false turns
--   the "Running low" section of the digest off for that user.
-- * low_alert: a stock item already dealt with in this low episode for a user
--   (it was in a digest, or it was on the shopping list). Rows are removed
--   once the item is no longer low, so the next episode alerts again.

-- +goose Up
ALTER TABLE notification_pref ADD COLUMN low_alerts boolean;

CREATE TABLE low_alert (
    user_id       uuid        NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
    stock_item_id uuid        NOT NULL REFERENCES stock_item (id) ON DELETE CASCADE,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, stock_item_id)
);
CREATE INDEX low_alert_stock ON low_alert (stock_item_id);

-- +goose Down
DROP TABLE low_alert;
ALTER TABLE notification_pref DROP COLUMN low_alerts;
