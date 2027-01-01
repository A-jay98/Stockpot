package capture

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Receipt review against what was already ticked (architecture-ux-aplus §8).
// Each receipt line is paired with at most one item ticked around the
// purchase and each item with at most one line. A paired line never adds
// stock and never changes an amount by itself: saving the receipt records its
// price, and only an amount the user picked from it is applied (save.go).

// TripLinkSlack is how far from the purchase time (the printed day at noon,
// else when the photo was sent) a trip may be and still be the receipt's
// ("snap it later from Receipts").
const TripLinkSlack = 14 * time.Hour

// TickedAfter is how long after the purchase time an item ticked outside the
// receipt's trip may still be the receipt's (crossed off at home, or the
// next day). Before the purchase, TripLinkSlack applies.
const TickedAfter = 36 * time.Hour

// PairLine is a receipt line as pairing sees it. Ingredient is the line's
// own, else its product's.
type PairLine struct {
	ID                  uuid.UUID
	Product, Ingredient *uuid.UUID
}

// TripItem is an item already ticked. Ingredient is its product's; Stock is
// what it was put away as, nil while it is in the cart.
type TripItem struct {
	ID                  uuid.UUID
	Product, Ingredient *uuid.UUID
	Stock               *uuid.UUID
}

// Pair matches receipt lines to ticked items: the same product first, then
// the same ingredient (the list said "Onions", the receipt "YELLOW ONIONS
// 3LB"). Lines and items are taken in order, each at most once. It returns
// line id → item id.
func Pair(lines []PairLine, items []TripItem) map[uuid.UUID]uuid.UUID {
	out := map[uuid.UUID]uuid.UUID{}
	taken := map[uuid.UUID]bool{}
	pass := func(li func(PairLine) *uuid.UUID, it func(TripItem) *uuid.UUID) {
		for _, l := range lines {
			if _, ok := out[l.ID]; ok {
				continue
			}
			lk := li(l)
			if lk == nil {
				continue
			}
			for _, i := range items {
				if taken[i.ID] {
					continue
				}
				if ik := it(i); ik != nil && *ik == *lk {
					out[l.ID] = i.ID
					taken[i.ID] = true
					break
				}
			}
		}
	}
	pass(func(l PairLine) *uuid.UUID { return l.Product }, func(i TripItem) *uuid.UUID { return i.Product })
	pass(func(l PairLine) *uuid.UUID { return l.Ingredient }, func(i TripItem) *uuid.UUID { return i.Ingredient })
	return out
}

// Reconcile (re)pairs a receipt's open lines with the items already ticked
// for it and stores each pairing in the line (shopping_item_id, and in
// stock_item_ids what the item was put away as), so review shows them as
// ticked and saving never adds them twice. Items another saved receipt
// already claimed are left out. A capture that isn't a receipt is left as it is.
func Reconcile(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID) error {
	var (
		kind  string
		trip  *uuid.UUID
		store *uuid.UUID
		at    time.Time
	)
	err := tx.QueryRow(ctx, `SELECT kind, trip_id, store_id, coalesce(purchased_at, created_at) FROM capture WHERE id = $1`, capture).
		Scan(&kind, &trip, &store, &at)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && kind != KindReceipt) {
		return nil
	}
	if err != nil {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT l.id, l.product_id, coalesce(l.ingredient_id, p.ingredient_id)
		FROM capture_line l LEFT JOIN product p ON p.id = l.product_id
		WHERE l.capture_id = $1 AND l.deleted_at IS NULL AND l.state NOT IN ('added', 'recorded', 'skipped')
		  AND (l.kind <> 'not_food' OR l.product_id IS NOT NULL)
		ORDER BY l.n`, capture)
	if err != nil {
		return err
	}
	lines, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (PairLine, error) {
		var l PairLine
		return l, r.Scan(&l.ID, &l.Product, &l.Ingredient)
	})
	if err != nil {
		return err
	}
	// Ticked in the receipt's trip, or still in the cart of its list, or
	// ticked anywhere around the purchase (a tick outside a trip puts the item
	// away at once), unless that trip was at another store. A ticked item
	// deleted without being put away was taken off the list, not bought.
	rows, err = tx.Query(ctx, `SELECT s.id, s.product_id, p.ingredient_id, s.stock_item_id
		FROM shopping_item s LEFT JOIN product p ON p.id = s.product_id LEFT JOIN shopping_trip t ON t.id = s.trip_id
		WHERE s.household_id = $1 AND s.checked_at IS NOT NULL AND (s.deleted_at IS NULL OR s.stock_item_id IS NOT NULL)
		  AND (s.trip_id = $2
		       OR s.trip_id IS NULL AND s.stock_item_id IS NULL
		          AND s.list_id = (SELECT list_id FROM shopping_trip WHERE id = $2)
		       OR s.checked_at BETWEEN $4::timestamptz - $6::interval AND $4::timestamptz + $7::interval
		          AND (t.store_id IS NULL OR $5::uuid IS NULL OR t.store_id = $5))
		  AND NOT EXISTS (SELECT 1 FROM capture_line c JOIN capture k ON k.id = c.capture_id
		                  WHERE c.shopping_item_id = s.id AND c.deleted_at IS NULL
		                    AND (c.capture_id <> $3 AND c.state IN ('added', 'recorded') AND k.undone_at IS NULL
		                         OR c.capture_id = $3 AND c.state = 'added')) -- kept by undo
		ORDER BY coalesce(s.trip_id = $2, false) DESC, s.checked_at, s.id`,
		hh, trip, capture, at, store, TripLinkSlack.String(), TickedAfter.String())
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (TripItem, error) {
		var i TripItem
		return i, r.Scan(&i.ID, &i.Product, &i.Ingredient, &i.Stock)
	})
	if err != nil {
		return err
	}
	pairs := Pair(lines, items)
	stock := map[uuid.UUID][]uuid.UUID{}
	for _, i := range items {
		if i.Stock != nil {
			stock[i.ID] = []uuid.UUID{*i.Stock}
		}
	}
	// A skipped line gives its item back.
	if _, err := tx.Exec(ctx, `UPDATE capture_line SET shopping_item_id = NULL, stock_item_ids = '{}'
		WHERE capture_id = $1 AND state = 'skipped' AND shopping_item_id IS NOT NULL`, capture); err != nil {
		return err
	}
	for _, l := range lines {
		var item *uuid.UUID
		put := []uuid.UUID{}
		if id, ok := pairs[l.ID]; ok {
			item = &id
			put = append(put, stock[id]...)
		}
		if _, err := tx.Exec(ctx, `UPDATE capture_line SET shopping_item_id = $2, stock_item_ids = $3
			WHERE id = $1 AND (shopping_item_id IS DISTINCT FROM $2 OR stock_item_ids <> $3)`, l.ID, item, put); err != nil {
			return err
		}
	}
	return nil
}

// LinkTrip ties a receipt read without a trip to the shopper's trip on the
// day it was bought: a trip that was under way around the purchase time
// (TripLinkSlack either side), at the receipt's store when both are known;
// an open trip first, else the latest finished. So an old receipt read
// during today's trip stays out of today's cart. It reports the trip, if any.
func LinkTrip(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID) (*uuid.UUID, error) {
	var trip *uuid.UUID
	err := tx.QueryRow(ctx, `SELECT t.id FROM capture c
		JOIN shopping_trip t ON t.household_id = c.household_id AND t.user_id = c.created_by AND t.deleted_at IS NULL
		WHERE c.id = $1 AND c.household_id = $2 AND c.trip_id IS NULL AND c.kind = 'receipt'
		  AND (c.store_id IS NULL OR t.store_id IS NULL OR t.store_id = c.store_id)
		  AND t.started_at <= coalesce(c.purchased_at, c.created_at) + $3::interval
		  AND coalesce(t.finished_at, now()) >= coalesce(c.purchased_at, c.created_at) - $3::interval
		ORDER BY t.finished_at IS NULL DESC, t.finished_at DESC LIMIT 1`, capture, hh, TripLinkSlack.String()).Scan(&trip)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `UPDATE capture SET trip_id = $2 WHERE id = $1`, capture, *trip)
	return trip, err
}
