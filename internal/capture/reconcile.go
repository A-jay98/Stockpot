package capture

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/inventory"
	"github.com/a-jay98/stockpot/internal/shopping"
)

// Receipt review for a shopping trip (architecture-ux-aplus §8). A receipt
// that belongs to a trip is reconciled against what was ticked in it: each
// receipt line is paired with at most one ticked item and each item with at
// most one line. A paired line never adds new stock on commit: it puts the
// ticked item away (or, if it was put away already, corrects that stock's
// amount from the receipt). Only lines that pair with nothing are extras.

// TripLinkSlack is how far from the purchase time (the printed day at noon,
// else when the photo was sent) a trip may be and still be the receipt's
// ("snap it later from Receipts").
const TripLinkSlack = 14 * time.Hour

// PairLine is a receipt line as pairing sees it. Ingredient is the line's
// own, else its product's.
type PairLine struct {
	ID                  uuid.UUID
	Product, Ingredient *uuid.UUID
}

// TripItem is an item ticked in the trip. Ingredient is its product's.
type TripItem struct {
	ID                  uuid.UUID
	Product, Ingredient *uuid.UUID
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

// tripOf is the trip a capture is reconciled against, if any.
func tripOf(ctx context.Context, tx pgx.Tx, capture uuid.UUID) (*uuid.UUID, error) {
	var trip *uuid.UUID
	err := tx.QueryRow(ctx, `SELECT trip_id FROM capture WHERE id = $1`, capture).Scan(&trip)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return trip, err
}

// Reconcile (re)pairs a trip receipt's open lines with the trip's ticked
// items and stores each pairing in capture_line.shopping_item_id, so review
// shows "Matched" and commit knows which lines update existing items. Items
// another committed receipt already claimed are left out. A capture without
// a trip is left as it is.
func Reconcile(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID) error {
	trip, err := tripOf(ctx, tx, capture)
	if err != nil || trip == nil {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT l.id, l.product_id, coalesce(l.ingredient_id, p.ingredient_id)
		FROM capture_line l LEFT JOIN product p ON p.id = l.product_id
		WHERE l.capture_id = $1 AND l.deleted_at IS NULL AND l.state NOT IN ('added', 'skipped')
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
	// Ticked in the trip and still bought (a ticked item deleted without
	// being put away was taken off the list, not bought), plus the trip
	// list's items ticked outside any trip and still in the cart: the
	// Finish trip sheet shows the same set (web: tripCart).
	rows, err = tx.Query(ctx, `SELECT s.id, s.product_id, p.ingredient_id
		FROM shopping_item s LEFT JOIN product p ON p.id = s.product_id
		WHERE s.household_id = $1 AND s.checked_at IS NOT NULL
		  AND (s.trip_id = $2 AND (s.deleted_at IS NULL OR s.stock_item_id IS NOT NULL)
		       OR s.trip_id IS NULL AND s.deleted_at IS NULL AND s.stock_item_id IS NULL
		          AND s.list_id = (SELECT list_id FROM shopping_trip WHERE id = $2))
		  AND NOT EXISTS (SELECT 1 FROM capture_line c JOIN capture k ON k.id = c.capture_id
		                  WHERE c.shopping_item_id = s.id AND c.capture_id <> $3
		                    AND c.state = 'added' AND c.deleted_at IS NULL AND k.undone_at IS NULL)
		ORDER BY s.checked_at, s.id`, hh, *trip, capture)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (TripItem, error) {
		var i TripItem
		return i, r.Scan(&i.ID, &i.Product, &i.Ingredient)
	})
	if err != nil {
		return err
	}
	pairs := Pair(lines, items)
	// A skipped line gives its item back.
	if _, err := tx.Exec(ctx, `UPDATE capture_line SET shopping_item_id = NULL
		WHERE capture_id = $1 AND state = 'skipped' AND shopping_item_id IS NOT NULL`, capture); err != nil {
		return err
	}
	for _, l := range lines {
		var item *uuid.UUID
		if id, ok := pairs[l.ID]; ok {
			item = &id
		}
		if _, err := tx.Exec(ctx, `UPDATE capture_line SET shopping_item_id = $2
			WHERE id = $1 AND shopping_item_id IS DISTINCT FROM $2`, l.ID, item); err != nil {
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

// reconcileLine commits a line paired with a ticked trip item: the item is
// put away from the line (its amount and spot) if it is still in the cart,
// or its stock takes the receipt's amount if it was put away already. The
// purchase the tick logged takes the receipt's amount. It returns the stock
// the line stands for.
func (s *Service) reconcileLine(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID, l line, product uuid.UUID, on time.Time, store *uuid.UUID) ([]uuid.UUID, error) {
	var (
		stock       *uuid.UUID
		itemProduct *uuid.UUID
	)
	err := tx.QueryRow(ctx, `SELECT stock_item_id, product_id FROM shopping_item WHERE id = $1 AND household_id = $2 FOR UPDATE`,
		*l.ShopItem, hh).Scan(&stock, &itemProduct)
	if err != nil {
		return nil, err
	}
	var d productDefaults
	if err := tx.QueryRow(ctx, `SELECT p.default_qty::text, p.default_unit FROM product p WHERE p.id = $1`, product).Scan(&d.Qty, &d.Unit); err != nil {
		return nil, err
	}
	amount, err := amountOf(ctx, tx, l, d)
	if err != nil {
		return nil, err
	}
	// The receipt's own amount (not a product default) is what fixes things.
	exact := amount.Kind == "exact" && l.Qty != nil && l.Unit != nil
	var items []uuid.UUID
	if stock != nil {
		if exact {
			if _, err := inventory.CorrectAmount(ctx, tx, hh, *stock, EventID(*stock, "receipt"), *amount.Quantity, *amount.Unit, capture); err != nil {
				return nil, err
			}
		}
		items = []uuid.UUID{*stock}
	} else {
		if items, err = addStock(ctx, tx, hh, capture, l, product, amount, on); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, `UPDATE shopping_item SET stock_item_id = $2 WHERE id = $1`, *l.ShopItem, items[0]); err != nil {
			return nil, err
		}
	}
	if exact && itemProduct != nil && *itemProduct == product {
		if err := shopping.CorrectPurchase(ctx, tx, hh, *l.ShopItem, store, *amount.Quantity, *amount.Unit); err != nil {
			return nil, err
		}
	}
	return items, nil
}
