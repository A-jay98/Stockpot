package capture_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/commands"
)

// A price fix changes the receipt's line and nothing in the kitchen or the
// purchases; before the receipt is saved, and for others, it is refused.
func TestPriceFix(t *testing.T) {
	e := newEnv(t)
	butter, other := e.product(t, "Butter"), e.product(t, "Margarine")
	l := &rline{raw: "BTR 454G", product: &butter, qty: ptr("454"), unit: ptr("g"), cents: 649}
	r := e.receipt(t, time.Now(), l)
	fix := func(kv map[string]any) commands.Result {
		kv["id"] = l.id
		return e.apply(t, cmd("capture.price.fix", kv))
	}
	if got := fix(map[string]any{"paidCents": 500}); got.Status != commands.StatusRejected {
		t.Fatalf("fixed a price in review: %+v", got)
	}
	e.save(t, r, pick(l.id, "add"))
	n, _, _ := e.purchases(t, butter)

	for _, bad := range []map[string]any{
		{"paidCents": -1}, {"state": "maybe"}, {"unit": "furlong"}, {"count": 0}, {"productId": uuid.New()},
	} {
		if got := fix(bad); got.Status != commands.StatusRejected {
			t.Fatalf("%v accepted: %+v", bad, got)
		}
	}
	if got := fix(map[string]any{"paidCents": 499, "qty": "400", "unit": "g", "count": 2, "state": "ok", "productId": other}); got.Status != commands.StatusApplied {
		t.Fatalf("fix: %+v", got)
	}
	var (
		paid, printed, count int
		qty, state           string
		product              uuid.UUID
	)
	row := func() {
		t.Helper()
		if err := e.pool.QueryRow(t.Context(), `SELECT coalesce(paid_cents, -1), price_cents, count, qty::text, coalesce(price_state, ''), product_id
			FROM capture_line WHERE id = $1`, l.id).Scan(&paid, &printed, &count, &qty, &state, &product); err != nil {
			t.Fatal(err)
		}
	}
	if row(); paid != 499 || printed != 649 || count != 2 || qty != "400" || state != "ok" || product != other {
		t.Fatalf("line %d %d %d %s %s %s", paid, printed, count, qty, state, product)
	}
	e.wantStock(t, "butter", butter, "454 g")
	if after, _, _ := e.purchases(t, butter); after != n {
		t.Fatalf("purchases %d, want %d", after, n)
	}
	// Null goes back to the receipt's price; the rest stays.
	fix(map[string]any{"paidCents": nil, "state": nil})
	if row(); paid != -1 || state != "" || count != 2 {
		t.Fatalf("after reset: %d %q %d", paid, state, count)
	}
}

func TestProductPriceApart(t *testing.T) {
	e := newEnv(t)
	p := e.product(t, "Kirkland butter")
	apart := func() (v bool) {
		t.Helper()
		if err := e.pool.QueryRow(t.Context(), `SELECT price_apart FROM product WHERE id = $1`, p).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	for _, want := range []bool{true, false} {
		e.ok(t, "catalog.product.update", map[string]any{"id": p, "priceApart": want})
		if apart() != want {
			t.Fatalf("price_apart = %v, want %v", !want, want)
		}
	}
}
