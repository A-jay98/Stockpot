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

func TestTripReceiptNeverDoublesAdds(t *testing.T) {
	for _, linked := range []bool{false, true} {
		name := "snapped from the trip"
		if linked {
			name = "snapped later, linked to the trip"
		}
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			s := tripWithReceipt(t, e, linked)
			if got := e.pairedItem(t, s.lOnions); got == nil || *got != s.onionItem {
				t.Fatalf("onions paired with %v, want %s", got, s.onionItem)
			}
			if got := e.pairedItem(t, s.lYogurt); got == nil || *got != s.yogurtItem {
				t.Fatalf("yogurt paired with %v, want %s", got, s.yogurtItem)
			}
			if got := e.pairedItem(t, s.lExtra); got != nil {
				t.Fatalf("bananas are not on the list, paired with %s", *got)
			}

			lines := []uuid.UUID{s.lOnions, s.lYogurt, s.lExtra}
			e.ok(t, "capture.commit", map[string]any{"id": s.receipt, "lines": lines})
			e.ok(t, "capture.commit", map[string]any{"id": s.receipt, "lines": lines}) // a replay adds nothing

			// Onions were still in the cart: put away once, as the receipt says.
			on := e.liveStock(t, s.onions)
			if len(on) != 1 || on[0].Qty != "3" || on[0].Unit != "lb" {
				t.Fatalf("onions stock = %+v, want one item of 3 lb", on)
			}
			var onionStock *uuid.UUID
			if err := e.pool.QueryRow(t.Context(), `SELECT stock_item_id FROM shopping_item WHERE id = $1`, s.onionItem).Scan(&onionStock); err != nil {
				t.Fatal(err)
			}
			if onionStock == nil || *onionStock != on[0].ID {
				t.Fatalf("onion item links %v, want %s", onionStock, on[0].ID)
			}
			// Yogurt was put away already: the same stock, corrected to 500 g.
			yo := e.liveStock(t, s.yogurt)
			if len(yo) != 1 || yo[0].ID != s.yogurtStock || yo[0].Qty != "500" || yo[0].Unit != "g" {
				t.Fatalf("yogurt stock = %+v, want %s corrected to 500 g", yo, s.yogurtStock)
			}
			// The extra is added.
			if ba := e.liveStock(t, s.bananas); len(ba) != 1 {
				t.Fatalf("bananas stock = %+v, want one item", ba)
			}
			// One purchase per product: the ticks', with the receipt's amounts.
			for _, p := range []struct {
				id        uuid.UUID
				qty, unit string
			}{{s.onions, "3", "lb"}, {s.yogurt, "500", "g"}, {s.bananas, "1.2", "kg"}} {
				var n int
				var qty, unit string
				if err := e.pool.QueryRow(t.Context(), `SELECT count(*), max(qty::text), max(unit) FROM purchase WHERE product_id = $1`, p.id).Scan(&n, &qty, &unit); err != nil {
					t.Fatal(err)
				}
				if n != 1 || qty != p.qty || unit != p.unit {
					t.Fatalf("product %s: %d purchases (%s %s), want 1 of %s %s", p.id, n, qty, unit, p.qty, p.unit)
				}
			}

			// Review takes the put-away onions off the list, as the app does.
			e.ok(t, "shopping.item.delete", map[string]any{"id": s.onionItem})
			// Undo takes back only what the receipt added; the yogurt put away
			// in the trip stays, and the onions go back to the cart.
			e.ok(t, "capture.undo", map[string]any{"id": s.receipt})
			if on := e.liveStock(t, s.onions); len(on) != 0 {
				t.Fatalf("onions after undo = %+v", on)
			}
			var checked bool
			if err := e.pool.QueryRow(t.Context(), `SELECT checked_at IS NOT NULL AND stock_item_id IS NULL AND deleted_at IS NULL FROM shopping_item WHERE id = $1`, s.onionItem).Scan(&checked); err != nil {
				t.Fatal(err)
			}
			if !checked {
				t.Fatal("onions should be back in the cart (ticked, not put away)")
			}
			if yo := e.liveStock(t, s.yogurt); len(yo) != 1 {
				t.Fatalf("yogurt after undo = %+v", yo)
			}
		})
	}
}

func TestSecondReceiptForTripDoesNotRepair(t *testing.T) {
	e := newEnv(t)
	s := tripWithReceipt(t, e, false)
	e.ok(t, "capture.commit", map[string]any{"id": s.receipt, "lines": []uuid.UUID{s.lOnions, s.lYogurt}})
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
