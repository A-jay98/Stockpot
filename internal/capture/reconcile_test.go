package capture_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/capture"
	"github.com/a-jay98/stockpot/internal/identity"
)

func TestPair(t *testing.T) {
	pa, pb, pc := uuid.New(), uuid.New(), uuid.New()
	onion, yogurt := uuid.New(), uuid.New()
	l1, l2, l3, l4 := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	i1, i2, i3 := uuid.New(), uuid.New(), uuid.New()
	got := capture.Pair(
		[]capture.PairLine{
			{ID: l1, Product: &pc, Ingredient: &onion}, // another onion product: pairs by ingredient
			{ID: l2, Product: &pb, Ingredient: &yogurt},
			{ID: l3, Product: &pb, Ingredient: &yogurt}, // a second yogurt: only one was ticked
			{ID: l4}, // unmatched line
		},
		[]capture.TripItem{
			{ID: i1, Product: &pa, Ingredient: &onion},
			{ID: i2, Product: &pb, Ingredient: &yogurt},
			{ID: i3, Product: &pa, Ingredient: &onion},
		},
	)
	want := map[uuid.UUID]uuid.UUID{l1: i1, l2: i2}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("line %s: got %s, want %s", k, got[k], v)
		}
	}
	// The same product beats the same ingredient, whatever the order.
	got = capture.Pair(
		[]capture.PairLine{{ID: l1, Product: &pa, Ingredient: &onion}},
		[]capture.TripItem{{ID: i1, Product: &pc, Ingredient: &onion}, {ID: i2, Product: &pa, Ingredient: &onion}},
	)
	if got[l1] != i2 {
		t.Fatalf("product match: got %v", got)
	}
}

type tripSetup struct {
	trip                     uuid.UUID
	onions, yogurt, bananas  uuid.UUID // products
	onionItem, yogurtItem    uuid.UUID // list items ticked in the trip
	yogurtStock, receipt     uuid.UUID
	lOnions, lYogurt, lExtra uuid.UUID // receipt lines
}

// tripWithReceipt: onions and yogurt ticked in a trip, yogurt already put
// away (× 2 ea), then a receipt for the trip with onions 3 lb, yogurt 500 g
// and bananas (not on the list).
func tripWithReceipt(t *testing.T, e *env, linkTrip bool) tripSetup {
	t.Helper()
	s := tripSetup{trip: uuid.New(), onionItem: uuid.New(), yogurtItem: uuid.New(), yogurtStock: uuid.New(), receipt: uuid.New()}
	s.onions, s.yogurt, s.bananas = e.product(t, "Onions"), e.product(t, "Greek yogurt"), e.product(t, "Bananas")
	e.ok(t, "shopping.item.add", map[string]any{"id": s.onionItem, "listId": e.list, "text": "Onions", "productId": s.onions, "qty": "1", "unit": "ea"})
	e.ok(t, "shopping.item.add", map[string]any{"id": s.yogurtItem, "listId": e.list, "text": "Greek yogurt", "productId": s.yogurt, "qty": "2", "unit": "ea"})
	e.ok(t, "shopping.trip.start", map[string]any{"id": s.trip, "listId": e.list})
	e.ok(t, "shopping.item.check", map[string]any{"id": s.onionItem, "tripId": s.trip})
	e.ok(t, "shopping.item.check", map[string]any{
		"id": s.yogurtItem, "tripId": s.trip,
		"inventory": map[string]any{"stockItemId": s.yogurtStock, "locationId": e.loc["fridge"]},
	})
	e.ok(t, "shopping.item.delete", map[string]any{"id": s.yogurtItem}) // put away: it leaves the list
	e.ok(t, "shopping.trip.finish", map[string]any{"id": s.trip})

	// The receipt as the job writes it (read and matched), in review.
	var trip *uuid.UUID
	if !linkTrip {
		trip = &s.trip
	}
	user := identity.PrincipalFrom(e.ctx).UserID
	err := pgx.BeginFunc(e.ctx, e.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(e.ctx, `INSERT INTO capture (id, household_id, kind, status, created_by, trip_id, blob_refs)
			VALUES ($1, $2, 'receipt', 'review', $3, $4, '{x}')`, s.receipt, e.hh, user, trip); err != nil {
			return err
		}
		add := func(n int, raw string, product uuid.UUID, qty, unit string, cents int) (uuid.UUID, error) {
			id := uuid.New()
			_, err := tx.Exec(e.ctx, `INSERT INTO capture_line (id, household_id, capture_id, n, raw, product_id, qty, unit, price_cents, match_source)
				VALUES ($1, $2, $3, $4, $5, $6, $7::text::numeric, $8, $9, 'rule')`, id, e.hh, s.receipt, n, raw, product, qty, unit, cents)
			return id, err
		}
		var err error
		if s.lOnions, err = add(1, "ONIONS YELLOW 3LB", s.onions, "3", "lb", 249); err != nil {
			return err
		}
		if s.lYogurt, err = add(2, "GREEK YOG 2% 500G", s.yogurt, "500", "g", 429); err != nil {
			return err
		}
		if s.lExtra, err = add(3, "BANANAS 1.2KG", s.bananas, "1.2", "kg", 162); err != nil {
			return err
		}
		if linkTrip {
			if _, err := capture.LinkTrip(e.ctx, tx, e.hh, s.receipt); err != nil {
				return err
			}
		}
		return capture.Reconcile(e.ctx, tx, e.hh, s.receipt)
	})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func (e *env) pairedItem(t *testing.T, line uuid.UUID) *uuid.UUID {
	t.Helper()
	var id *uuid.UUID
	if err := e.pool.QueryRow(t.Context(), `SELECT shopping_item_id FROM capture_line WHERE id = $1`, line).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

type liveRow struct {
	ID        uuid.UUID
	Qty, Unit string
}

func (e *env) liveStock(t *testing.T, product uuid.UUID) []liveRow {
	t.Helper()
	rows, err := e.pool.Query(t.Context(), `SELECT id, coalesce(quantity::text, ''), coalesce(unit, '') FROM stock_item
		WHERE household_id = $1 AND product_id = $2 AND deleted_at IS NULL ORDER BY created_at`, e.hh, product)
	if err != nil {
		t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[liveRow])
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestSecondReceiptForTripDoesNotRepair(t *testing.T) {
	e := newEnv(t)
	s := tripWithReceipt(t, e, false)
	e.save(t, s.receipt, pick(s.lOnions, "price"), pick(s.lYogurt, "price"))
	// A second receipt photo of the same trip: its onions are not the ticked ones any more.
	second, line := uuid.New(), uuid.New()
	err := pgx.BeginFunc(e.ctx, e.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(e.ctx, `INSERT INTO capture (id, household_id, kind, status, trip_id, blob_refs) VALUES ($1, $2, 'receipt', 'review', $3, '{x}')`,
			second, e.hh, s.trip); err != nil {
			return err
		}
		if _, err := tx.Exec(e.ctx, `INSERT INTO capture_line (id, household_id, capture_id, n, raw, product_id) VALUES ($1, $2, $3, 1, 'ONIONS', $4)`,
			line, e.hh, second, s.onions); err != nil {
			return err
		}
		return capture.Reconcile(e.ctx, tx, e.hh, second)
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := e.pairedItem(t, line); got != nil {
		t.Fatalf("second receipt paired with %s, already claimed", *got)
	}
}

func TestReceiptPickChangeRepairs(t *testing.T) {
	e := newEnv(t)
	s := tripWithReceipt(t, e, false)
	// The extra was really the onions: re-pointing it moves the pairing.
	e.ok(t, "capture.line.update", map[string]any{"id": s.lOnions, "productId": s.bananas})
	if got := e.pairedItem(t, s.lOnions); got != nil {
		t.Fatalf("re-pointed line still paired with %s", *got)
	}
	e.ok(t, "capture.line.update", map[string]any{"id": s.lExtra, "productId": s.onions})
	if got := e.pairedItem(t, s.lExtra); got == nil || *got != s.onionItem {
		t.Fatalf("got %v, want onions item", got)
	}
}

func TestReceiptPairsItemsTickedBeforeTheTripNotSkippedLines(t *testing.T) {
	e := newEnv(t)
	s := tripWithReceipt(t, e, false)
	// Butter ticked at home before the trip, still in the cart: the receipt's butter is it.
	butter, item, line := e.product(t, "Butter"), uuid.New(), uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": item, "listId": e.list, "text": "Butter", "productId": butter})
	e.ok(t, "shopping.item.check", map[string]any{"id": item})
	err := pgx.BeginFunc(e.ctx, e.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(e.ctx, `INSERT INTO capture_line (id, household_id, capture_id, n, raw, product_id) VALUES ($1, $2, $3, 4, 'BUTTER', $4)`,
			line, e.hh, s.receipt, butter); err != nil {
			return err
		}
		// A skipped line never takes a ticked item.
		if _, err := tx.Exec(e.ctx, `UPDATE capture_line SET state = 'skipped' WHERE id = $1`, s.lOnions); err != nil {
			return err
		}
		return capture.Reconcile(e.ctx, tx, e.hh, s.receipt)
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := e.pairedItem(t, line); got == nil || *got != item {
		t.Fatalf("butter paired with %v, want %s", got, item)
	}
	if got := e.pairedItem(t, s.lOnions); got != nil {
		t.Fatalf("skipped line paired with %s", *got)
	}
}
