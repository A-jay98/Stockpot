package inventory

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// What new stock means for the stock already there: the product is no longer
// running low, and a purchase identical to what's in the kitchen joins it
// instead of showing as a second row.

// untouchedEvent is true for an event e that says nothing about someone using
// or changing the item: joining and separating are our own bookkeeping, and a
// receipt's amount that was undone again leaves the item as it was added.
const untouchedEvent = `coalesce(e.reason IN ('merged', 'unmerged') OR e.capture_id IS NOT NULL AND (e.reason = 'undo'
	OR e.reason = 'receipt' AND EXISTS (SELECT 1 FROM stock_event u WHERE u.stock_item_id = e.stock_item_id
		AND u.capture_id = e.capture_id AND u.reason = 'undo' AND u.rev > e.rev)), false)`

// Restocked clears "running low" on the product's other items, because item
// just came in. Undoing the add marks them low again (relow).
func Restocked(ctx context.Context, tx pgx.Tx, hh, item uuid.UUID) error {
	rows, err := tx.Query(ctx, `UPDATE stock_item o SET low = false FROM stock_item n
		WHERE n.id = $1 AND n.household_id = $2 AND coalesce(n.level NOT IN ('low', 'almost_out'), true)
			AND o.household_id = $2 AND o.product_id = n.product_id AND o.id <> n.id AND o.low AND o.deleted_at IS NULL
		RETURNING o.id`, item, hh)
	if err != nil {
		return err
	}
	return lowEvents(ctx, tx, hh, rows, "restocked")
}

// relow marks low again what the add of item cleared, unless the low flag was
// changed since or the product was restocked another time after it.
func relow(ctx context.Context, tx pgx.Tx, hh, item uuid.UUID) error {
	rows, err := tx.Query(ctx, `UPDATE stock_item o SET low = true
		FROM stock_event a JOIN stock_item n ON n.id = a.stock_item_id, stock_event e
		WHERE a.stock_item_id = $1 AND a.kind = 'add' AND n.household_id = $2
			AND o.household_id = $2 AND o.product_id = n.product_id AND o.id <> n.id AND o.deleted_at IS NULL
			AND e.stock_item_id = o.id AND e.kind = 'low' AND e.reason = 'restocked' AND e.command_id = a.command_id
			AND NOT EXISTS (SELECT 1 FROM stock_event x WHERE x.stock_item_id = o.id AND x.kind = 'low' AND x.rev > e.rev)
			AND NOT EXISTS (SELECT 1 FROM stock_item s JOIN stock_event x ON x.stock_item_id = s.id AND x.kind = 'add'
				WHERE s.household_id = $2 AND s.product_id = o.product_id AND s.id <> n.id AND s.deleted_at IS NULL AND x.rev > e.rev)
		RETURNING o.id`, item, hh)
	if err != nil {
		return err
	}
	return lowEvents(ctx, tx, hh, rows, "marked")
}

func lowEvents(ctx context.Context, tx pgx.Tx, hh uuid.UUID, rows pgx.Rows, reason string) error {
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := writeEvent(ctx, tx, hh, event{ID: uuid.New(), Item: id, Kind: "low", Reason: &reason}); err != nil {
			return err
		}
	}
	return nil
}

type mergedItem struct {
	ID       uuid.UUID
	Quantity string
	Unit     *string
	Location *uuid.UUID
}

func scanMerged(r pgx.CollectableRow) (m mergedItem, err error) {
	err = r.Scan(&m.ID, &m.Quantity, &m.Unit, &m.Location)
	return
}

// Merge joins into a bought item the stock that is the same in every way the
// kitchen shows: product, place, unit, expiry and freezing date. Anything
// opened, thawed, noted, split off, cooked, marked low or in the meal plan
// stays its own row. The bought item survives because clients and the list
// already know its id; what joined it keeps its own amount, so unmerge can
// separate them again.
func Merge(ctx context.Context, tx pgx.Tx, hh, item uuid.UUID) error {
	rows, err := tx.Query(ctx, `UPDATE stock_item o SET deleted_at = now(), merged_into = n.id FROM stock_item n
		WHERE n.id = $1 AND n.household_id = $2 AND n.deleted_at IS NULL AND n.source = 'shopping'
			AND o.household_id = $2 AND o.id <> n.id AND o.deleted_at IS NULL
			AND o.source IN ('manual', 'shopping', 'capture') AND o.parent_item_id IS NULL
			AND o.product_id = n.product_id AND o.location_id IS NOT DISTINCT FROM n.location_id
			AND o.amount_kind = 'exact' AND n.amount_kind = 'exact' AND o.quantity > 0 AND n.quantity > 0
			AND coalesce(o.unit, 'ea') = coalesce(n.unit, 'ea')
			AND o.expires_on IS NOT DISTINCT FROM n.expires_on AND o.expiry_kind IS NOT DISTINCT FROM n.expiry_kind
			AND o.frozen_on IS NOT DISTINCT FROM n.frozen_on
			AND num_nonnulls(o.opened_on, n.opened_on, o.thawed_on, n.thawed_on) = 0
			AND coalesce(o.note, '') = '' AND coalesce(n.note, '') = '' AND NOT o.low AND NOT n.low
			AND NOT EXISTS (SELECT 1 FROM plan_entry p WHERE p.stock_item_id = o.id AND p.deleted_at IS NULL)
		RETURNING o.id, o.quantity::text, o.unit, o.location_id`, item, hh)
	if err != nil {
		return err
	}
	old, err := pgx.CollectRows(rows, scanMerged)
	if err != nil {
		return err
	}
	for _, m := range old {
		if err := moveAmount(ctx, tx, hh, m, item, "merged"); err != nil {
			return err
		}
	}
	return nil
}

// unmerge separates again what Merge joined into item. The caller has checked
// that nobody used or changed item since, so its amount still holds theirs.
func unmerge(ctx context.Context, tx pgx.Tx, hh, item uuid.UUID) error {
	rows, err := tx.Query(ctx, `UPDATE stock_item SET deleted_at = NULL, merged_into = NULL
		WHERE merged_into = $1 AND household_id = $2 RETURNING id, quantity::text, unit, location_id`, item, hh)
	if err != nil {
		return err
	}
	old, err := pgx.CollectRows(rows, scanMerged)
	if err != nil {
		return err
	}
	for _, m := range old {
		if err := moveAmount(ctx, tx, hh, m, item, "unmerged"); err != nil {
			return err
		}
	}
	return nil
}

// moveAmount puts m's amount into item (merged) or takes it out (unmerged),
// with an event on both.
func moveAmount(ctx context.Context, tx pgx.Tx, hh uuid.UUID, m mergedItem, item uuid.UUID, reason string) error {
	in := reason == "merged"
	onItem, onOld := delta(!in, &m.Quantity, nil), delta(in, &m.Quantity, nil)
	if _, err := tx.Exec(ctx, `UPDATE stock_item SET quantity = quantity + $2::text::numeric WHERE id = $1`, item, *onItem); err != nil {
		return err
	}
	if err := writeEvent(ctx, tx, hh, event{ID: uuid.New(), Item: m.ID, Kind: "adjust", Delta: onOld, Unit: m.Unit, Reason: &reason}); err != nil {
		return err
	}
	return writeEvent(ctx, tx, hh, event{ID: uuid.New(), Item: item, Kind: "adjust", Delta: onItem, Unit: m.Unit, To: m.Location, Reason: &reason})
}

// untouched reports whether item is live and nobody used, moved or changed it
// since it was added.
func untouched(ctx context.Context, tx pgx.Tx, hh, item uuid.UUID) (bool, error) {
	var ok bool
	err := tx.QueryRow(ctx, `SELECT NOT EXISTS (SELECT 1 FROM stock_event e
			WHERE e.stock_item_id = s.id AND e.kind <> 'add' AND NOT `+untouchedEvent+`)
		FROM stock_item s WHERE s.id = $1 AND s.household_id = $2 AND s.deleted_at IS NULL FOR UPDATE`, item, hh).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return ok, err
}
