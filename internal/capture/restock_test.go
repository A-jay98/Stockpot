package capture_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/inventory"
)

// A purchase that joined older stock: the receipt corrects only what was
// bought, and undoing the receipt joins them again.
func TestReceiptAmountLeavesJoinedStockAlone(t *testing.T) {
	e := newEnv(t)
	s := tripWithReceipt(t, e, false)
	if _, err := e.pool.Exec(t.Context(), `INSERT INTO stock_item (id, household_id, product_id, location_id, quantity, unit, expires_on, expiry_kind, frozen_on)
		SELECT $2, household_id, product_id, location_id, 1, unit, expires_on, expiry_kind, frozen_on FROM stock_item WHERE id = $1`, s.yogurtStock, uuid.New()); err != nil {
		t.Fatal(err)
	}
	tx, err := e.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if err := inventory.Merge(t.Context(), tx, e.hh, s.yogurtStock); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	e.wantStock(t, "joined", s.yogurt, "3 ea")
	e.save(t, s.receipt, pick(s.lYogurt, "amount", "stockItemId", s.yogurtStock, "qty", "500", "unit", "g"))
	if got := e.liveStock(t, s.yogurt); len(got) != 2 {
		t.Fatalf("corrected: %+v, want 1 ea and 500 g apart", got)
	}
	e.ok(t, "capture.undo", map[string]any{"id": s.receipt})
	e.wantStock(t, "after undo", s.yogurt, "3 ea")
}
