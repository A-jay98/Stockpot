package shopping_test

import (
	"slices"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// stockEnv has a toothpaste in the bathroom that is running low, and puts
// bought ones away next to it.
type stockEnv struct {
	*env
	product, loc, old uuid.UUID
}

func newStockEnv(t *testing.T) *stockEnv {
	t.Helper()
	e := &stockEnv{env: newEnv(t), product: uuid.New(), old: uuid.New()}
	if err := e.pool.QueryRow(t.Context(), `SELECT id FROM location WHERE household_id = $1 AND kind = 'pantry'`, e.hh).Scan(&e.loc); err != nil {
		t.Fatal(err)
	}
	e.exec(t, `INSERT INTO product (id, household_id, name) VALUES ($1, $2, 'Toothpaste')`, e.product, e.hh)
	e.exec(t, `INSERT INTO stock_item (id, household_id, product_id, location_id, quantity, unit, expiry_kind, low) VALUES ($1, $2, $3, $4, 1, 'ea', 'none', true)`,
		e.old, e.hh, e.product, e.loc)
	return e
}

func (e *stockEnv) exec(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(t.Context(), q, args...); err != nil {
		t.Fatal(err)
	}
}

// buy ticks a new list item and puts it away with the given inventory fields.
func (e *stockEnv) buy(t *testing.T, qty string, extra map[string]any) (item, stock uuid.UUID) {
	t.Helper()
	item, stock = e.addItem(t, map[string]any{"productId": e.product, "qty": qty, "unit": "ea"}), uuid.New()
	inv := map[string]any{"stockItemId": stock, "locationId": e.loc}
	for k, v := range extra {
		inv[k] = v
	}
	e.mustDo(t, "shopping.item.check", map[string]any{"id": item, "inventory": inv})
	return
}

// want compares the live rows, as "4" or "1 low", in any order.
func (e *stockEnv) want(t *testing.T, what string, want ...string) {
	t.Helper()
	rows, err := e.pool.Query(t.Context(), `SELECT quantity::text || CASE WHEN low THEN ' low' ELSE '' END
		FROM stock_item WHERE household_id = $1 AND deleted_at IS NULL ORDER BY 1`, e.hh)
	if err != nil {
		t.Fatal(err)
	}
	got, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, want) {
		t.Fatalf("%s: %v, want %v", what, got, want)
	}
}

var noExpiry = map[string]any{"expiryKind": "none"}

func TestBuyingALowItemJoinsItAndUndoRestoresIt(t *testing.T) {
	e := newStockEnv(t)
	item, stock := e.buy(t, "4", noExpiry)
	e.want(t, "bought", "5")
	e.mustDo(t, "shopping.item.take_back", map[string]any{"id": item, "stockItemId": stock})
	e.want(t, "undone", "1 low")
	// And again: the restored item joins the next purchase too.
	e.buy(t, "2", noExpiry)
	e.want(t, "bought again", "3")
}

func TestBuyingKeepsDifferentStockApart(t *testing.T) {
	e := newStockEnv(t)
	item, stock := e.buy(t, "4", map[string]any{"expiresOn": "2028-01-01"})
	e.want(t, "another date", "1", "4")
	e.mustDo(t, "shopping.item.take_back", map[string]any{"id": item, "stockItemId": stock})
	e.want(t, "undone", "1 low")
	e.exec(t, `UPDATE stock_item SET opened_on = '2026-12-01' WHERE id = $1`, e.old)
	e.buy(t, "4", noExpiry)
	e.want(t, "opened", "1", "4")
}

func TestUndoAfterAnotherPurchaseStaysRestocked(t *testing.T) {
	e := newStockEnv(t)
	item, stock := e.buy(t, "4", map[string]any{"expiresOn": "2028-01-01"})
	e.buy(t, "2", map[string]any{"expiresOn": "2029-01-01"})
	e.mustDo(t, "shopping.item.take_back", map[string]any{"id": item, "stockItemId": stock})
	e.want(t, "one purchase left", "1", "2")
}

func TestUsedPurchaseStaysJoined(t *testing.T) {
	e := newStockEnv(t)
	item, stock := e.buy(t, "4", noExpiry)
	e.exec(t, `INSERT INTO stock_event (id, household_id, stock_item_id, kind, delta) VALUES (gen_random_uuid(), $1, $2, 'consume', -1)`, e.hh, stock)
	e.exec(t, `UPDATE stock_item SET quantity = 4 WHERE id = $1`, stock)
	e.mustDo(t, "shopping.item.take_back", map[string]any{"id": item, "stockItemId": stock})
	e.want(t, "used since", "4")
}
