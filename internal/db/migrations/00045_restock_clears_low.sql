-- Buying more of something running low clears the low flag, and a purchase
-- identical to stock already there joins it (internal/inventory/restock.go).
-- merged_into: the item this one's amount went into; undo separates them.
-- The updates bring items bought before this into the same state.

-- +goose Up
ALTER TABLE stock_item ADD COLUMN merged_into uuid REFERENCES stock_item (id);
CREATE INDEX stock_item_merged_into ON stock_item (merged_into) WHERE merged_into IS NOT NULL;

-- Low items with newer stock that isn't low, added after they were last marked.
WITH cleared AS (
    UPDATE stock_item o SET low = false
    WHERE o.low AND o.deleted_at IS NULL AND EXISTS (
        SELECT 1 FROM stock_item n
        WHERE n.household_id = o.household_id AND n.product_id = o.product_id AND n.id <> o.id AND n.deleted_at IS NULL
            AND n.source IN ('manual', 'shopping', 'capture') AND n.parent_item_id IS NULL AND NOT n.low
            AND coalesce(n.level NOT IN ('low', 'almost_out'), true) AND coalesce(n.quantity, 1) > 0
            AND n.created_at > coalesce(
                (SELECT max(e.created_at) FROM stock_event e WHERE e.stock_item_id = o.id AND e.kind = 'low' AND e.reason = 'marked'),
                o.created_at))
    RETURNING o.id, o.household_id
)
INSERT INTO stock_event (id, household_id, stock_item_id, kind, reason)
SELECT gen_random_uuid(), household_id, id, 'low', 'restocked' FROM cleared;

-- Join identical older stock into the newest purchase, as Merge does.
WITH mergeable AS (
    SELECT s.*, first_value(s.id) OVER w AS survivor
    FROM stock_item s
    WHERE s.deleted_at IS NULL AND s.source IN ('manual', 'shopping', 'capture') AND s.parent_item_id IS NULL
        AND s.amount_kind = 'exact' AND s.quantity > 0 AND NOT s.low AND coalesce(s.note, '') = ''
        AND s.opened_on IS NULL AND s.thawed_on IS NULL
        AND NOT EXISTS (SELECT 1 FROM plan_entry p WHERE p.stock_item_id = s.id AND p.deleted_at IS NULL)
    WINDOW w AS (
        PARTITION BY s.household_id, s.product_id, s.location_id, coalesce(s.unit, 'ea'), s.expires_on, s.expiry_kind, s.frozen_on
        ORDER BY (s.source = 'shopping') DESC, s.created_at DESC, s.id)
)
UPDATE stock_item o SET merged_into = n.id, deleted_at = now()
FROM mergeable m JOIN stock_item n ON n.id = m.survivor
WHERE o.id = m.id AND o.id <> n.id AND n.source = 'shopping' AND o.created_at <= n.created_at;

UPDATE stock_item n SET quantity = n.quantity + m.total
FROM (SELECT merged_into, sum(quantity) AS total FROM stock_item WHERE merged_into IS NOT NULL GROUP BY 1) m
WHERE n.id = m.merged_into;

INSERT INTO stock_event (id, household_id, stock_item_id, kind, delta, unit, reason)
SELECT gen_random_uuid(), household_id, id, 'adjust', -quantity, unit, 'merged' FROM stock_item WHERE merged_into IS NOT NULL
UNION ALL
SELECT gen_random_uuid(), household_id, merged_into, 'adjust', quantity, unit, 'merged' FROM stock_item WHERE merged_into IS NOT NULL;

-- +goose Down
-- Joined items stay joined; only the link that separates them goes.
ALTER TABLE stock_item DROP COLUMN merged_into;
