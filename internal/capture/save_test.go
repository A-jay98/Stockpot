package capture_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/capture"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

func pick(line uuid.UUID, action string, kv ...any) map[string]any {
	p := map[string]any{"id": line, "action": action}
	for i := 0; i < len(kv); i += 2 {
		p[kv[i].(string)] = kv[i+1]
	}
	return p
}

func (e *env) save(t *testing.T, receipt uuid.UUID, picks ...map[string]any) {
	t.Helper()
	e.ok(t, "capture.receipt.save", map[string]any{"id": receipt, "lines": picks})
}

type rline struct {
	raw       string
	product   *uuid.UUID
	qty, unit *string
	count     int
	cents     int
	id        uuid.UUID
}

// receipt writes a receipt in review, bought at `at`, as the reader does.
func (e *env) receipt(t *testing.T, at time.Time, lines ...*rline) uuid.UUID {
	t.Helper()
	id := uuid.New()
	err := pgx.BeginFunc(e.ctx, e.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(e.ctx, `INSERT INTO capture (id, household_id, kind, status, created_by, purchased_at, blob_refs)
			VALUES ($1, $2, 'receipt', 'review', $3, $4, '{x}')`, id, e.hh, identity.PrincipalFrom(e.ctx).UserID, at); err != nil {
			return err
		}
		for i, l := range lines {
			l.id = uuid.New()
			if _, err := tx.Exec(e.ctx, `INSERT INTO capture_line (id, household_id, capture_id, n, raw, product_id, qty, unit, count, price_cents, match_source)
				VALUES ($1, $2, $3, $4, $5, $6, $7::text::numeric, $8, $9, $10, 'rule')`,
				l.id, e.hh, id, i+1, l.raw, l.product, l.qty, l.unit, max(l.count, 1), l.cents); err != nil {
				return err
			}
		}
		return capture.Reconcile(e.ctx, tx, e.hh, id)
	})
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// tickedAtHome ticks an item outside a trip: it is put away at once and
// leaves the list, as the app does.
func (e *env) tickedAtHome(t *testing.T, product uuid.UUID, name, qty string) (item, stock uuid.UUID) {
	t.Helper()
	item, stock = uuid.New(), uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": item, "listId": e.list, "text": name, "productId": product, "qty": qty, "unit": "ea"})
	e.ok(t, "shopping.item.check", map[string]any{"id": item, "inventory": map[string]any{"stockItemId": stock}})
	e.ok(t, "shopping.item.delete", map[string]any{"id": item})
	return item, stock
}

func (e *env) purchases(t *testing.T, product uuid.UUID) (n int, qty, unit string) {
	t.Helper()
	if err := e.pool.QueryRow(t.Context(), `SELECT count(*), coalesce(max(qty::text), ''), coalesce(max(unit), '') FROM purchase WHERE product_id = $1`,
		product).Scan(&n, &qty, &unit); err != nil {
		t.Fatal(err)
	}
	return n, qty, unit
}

func (e *env) wantStock(t *testing.T, what string, product uuid.UUID, want ...string) {
	t.Helper()
	got := e.liveStock(t, product)
	ok := len(got) == len(want)
	for i := range got {
		ok = ok && got[i].Qty+" "+got[i].Unit == want[i]
	}
	if !ok {
		t.Fatalf("%s: stock %+v, want %v", what, got, want)
	}
}

// The case that matters most: everything was ticked already, then the
// receipt is saved for its prices. Nothing in the kitchen or on the list moves.
func TestReceiptPricesOnlyChangeNothing(t *testing.T) {
	for _, linked := range []bool{false, true} {
		e := newEnv(t)
		s := tripWithReceipt(t, e, linked)
		snapshot := func() (out string) {
			if err := e.pool.QueryRow(t.Context(), `SELECT concat(
				(SELECT string_agg(s::text, '|' ORDER BY id) FROM stock_item s),
				(SELECT string_agg(s::text, '|' ORDER BY id) FROM stock_event s),
				(SELECT string_agg(s::text, '|' ORDER BY id) FROM shopping_item s),
				(SELECT string_agg(s::text, '|' ORDER BY id) FROM purchase s))`).Scan(&out); err != nil {
				t.Fatal(err)
			}
			return out
		}
		before := snapshot()
		picks := []map[string]any{pick(s.lOnions, "price"), pick(s.lYogurt, "price"), pick(s.lExtra, "price")}
		e.save(t, s.receipt, picks...)
		e.save(t, s.receipt, picks...) // a replay
		if after := snapshot(); after != before {
			t.Fatalf("saving prices changed something:\n%s\n%s", before, after)
		}
		for _, l := range []uuid.UUID{s.lOnions, s.lYogurt, s.lExtra} {
			if st, _, _ := e.lineRow(t, l); st != "recorded" {
				t.Fatalf("line state %s, want recorded", st)
			}
		}
		if st, sum, _ := e.summary(t, s.receipt); st != "committed" || sum["added"] != float64(0) {
			t.Fatalf("receipt %s %v", st, sum)
		}
		e.ok(t, "capture.delete", map[string]any{"id": s.receipt}) // it added nothing
	}
}

// Ticked outside a trip (the tick puts it away), then the receipt: matched,
// and never added a second time even when asked to.
func TestReceiptMatchesItemsTickedOutsideATrip(t *testing.T) {
	e := newEnv(t)
	milk, eggs := e.product(t, "Milk"), e.product(t, "Eggs")
	item, stock := e.tickedAtHome(t, milk, "Milk", "1")
	lMilk, lEggs := &rline{raw: "MILK 2L", product: &milk, qty: ptr("2"), unit: ptr("l"), cents: 549}, &rline{raw: "EGGS", product: &eggs, cents: 399}
	r := e.receipt(t, time.Now(), lMilk, lEggs)
	if _, items, shop := e.lineRow(t, lMilk.id); shop == nil || *shop != item || len(items) != 1 || items[0] != stock {
		t.Fatalf("milk paired with %v %v, want %s %s", shop, items, item, stock)
	}
	// Eggs are ticked after the receipt was read: opening it pairs them too.
	e.tickedAtHome(t, eggs, "Eggs", "1")
	e.ok(t, "capture.receipt.match", map[string]any{"id": r})
	if e.pairedItem(t, lEggs.id) == nil {
		t.Fatal("eggs not paired after capture.receipt.match")
	}
	e.save(t, r, pick(lMilk.id, "add"), pick(lEggs.id, "add"))
	e.wantStock(t, "milk", milk, "1 ea")
	e.wantStock(t, "eggs", eggs, "1 ea")
}

func TestReceiptIgnoresTicksFromAnotherDay(t *testing.T) {
	e := newEnv(t)
	milk := e.product(t, "Milk")
	e.tickedAtHome(t, milk, "Milk", "1")
	for _, at := range []time.Time{time.Now().Add(-4 * 24 * time.Hour), time.Now().Add(20 * time.Hour)} {
		l := &rline{raw: "MILK", product: &milk}
		e.receipt(t, at, l)
		if got := e.pairedItem(t, l.id); got != nil {
			t.Fatalf("receipt of %s paired with %s", at, *got)
		}
	}
}

func TestReceiptAmountOnlyWhenPickedAndUndone(t *testing.T) {
	e := newEnv(t)
	s := tripWithReceipt(t, e, false)
	// Another stock than the one matched is refused as a pick: price only.
	e.save(t, s.receipt, pick(s.lYogurt, "amount", "stockItemId", s.yogurtStock, "qty", "500", "unit", "g"),
		pick(s.lOnions, "amount", "stockItemId", uuid.New(), "qty", "3", "unit", "lb"))
	e.wantStock(t, "yogurt", s.yogurt, "500 g")
	e.wantStock(t, "onions still in the cart", s.onions)
	if n, q, u := e.purchases(t, s.yogurt); n != 1 || q != "500" || u != "g" {
		t.Fatalf("yogurt purchase %d %s %s", n, q, u)
	}
	if st, _, _ := e.lineRow(t, s.lOnions); st != "recorded" {
		t.Fatalf("onions line %s", st)
	}
	e.ok(t, "capture.undo", map[string]any{"id": s.receipt})
	e.wantStock(t, "yogurt after undo", s.yogurt, "2 ea")
	if n, q, u := e.purchases(t, s.yogurt); n != 1 || q != "2" || u != "ea" {
		t.Fatalf("yogurt purchase after undo %d %s %s", n, q, u)
	}
	if _, sum, _ := e.summary(t, s.receipt); len(sum["kept"].([]any)) != 0 {
		t.Fatalf("kept %v", sum["kept"])
	}
}

func TestReceiptUndoKeepsAmountOfUsedStock(t *testing.T) {
	e := newEnv(t)
	s := tripWithReceipt(t, e, false)
	e.save(t, s.receipt, pick(s.lYogurt, "amount", "stockItemId", s.yogurtStock, "qty", "500", "unit", "g"))
	e.ok(t, "inventory.stock.consume", map[string]any{"id": s.yogurtStock, "eventId": uuid.New(), "quantity": "100", "unit": "g"})
	if got := e.apply(t, cmd("capture.undo", map[string]any{"id": s.receipt})); got.Status != commands.StatusRejected {
		t.Fatalf("nothing is left to undo: %+v", got)
	}
	e.wantStock(t, "used yogurt", s.yogurt, "400 g")
}

// Bought two, one for a friend: one goes in the kitchen, the line keeps both
// for its price, and undo puts the item back on the list.
func TestReceiptTicksPickedItemWithItsOwnCount(t *testing.T) {
	e := newEnv(t)
	butter, chips := e.product(t, "Butter"), e.product(t, "Chips")
	item := uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": item, "listId": e.list, "text": "Butter", "productId": butter})
	lButter := &rline{raw: "2 @ BUTTER 454G", product: &butter, qty: ptr("454"), unit: ptr("g"), count: 2, cents: 1198}
	lChips := &rline{raw: "CHIPS", product: &chips, count: 3, cents: 900}
	lSkip := &rline{raw: "GUM", cents: 100}
	r := e.receipt(t, time.Now(), lButter, lChips, lSkip)
	e.save(t, r, pick(lButter.id, "tick", "shoppingItemId", item, "count", 1), pick(lChips.id, "add", "count", 1))
	e.wantStock(t, "butter", butter, "454 g")
	e.wantStock(t, "chips", chips, "1 ea")
	var count int
	var checked bool
	if err := e.pool.QueryRow(t.Context(), `SELECT l.count, s.checked_at IS NOT NULL AND s.stock_item_id = l.stock_item_ids[1]
		FROM capture_line l JOIN shopping_item s ON s.id = l.shopping_item_id WHERE l.id = $1`, lButter.id).Scan(&count, &checked); err != nil {
		t.Fatal(err)
	}
	if count != 2 || !checked {
		t.Fatalf("line count %d, item ticked %v", count, checked)
	}
	if st, _, _ := e.lineRow(t, lSkip.id); st != "skipped" {
		t.Fatalf("line left out: %s", st)
	}
	if r := e.apply(t, cmd("capture.delete", map[string]any{"id": r})); r.Status != commands.StatusRejected {
		t.Fatal("deleted a receipt that added items")
	}
	e.ok(t, "capture.undo", map[string]any{"id": r})
	e.wantStock(t, "butter after undo", butter)
	var open bool
	if err := e.pool.QueryRow(t.Context(), `SELECT checked_at IS NULL AND stock_item_id IS NULL AND deleted_at IS NULL FROM shopping_item WHERE id = $1`, item).Scan(&open); err != nil || !open {
		t.Fatalf("butter back on the list: %v %v", open, err)
	}
	if n, _, _ := e.purchases(t, butter); n != 0 {
		t.Fatalf("butter purchases after undo: %d", n)
	}
}

// An item ticked on another phone between opening the review and saving it.
func TestReceiptTickOfItemTickedMeanwhile(t *testing.T) {
	e := newEnv(t)
	butter := e.product(t, "Butter")
	l := &rline{raw: "BUTTER", product: &butter}
	item, stock := uuid.New(), uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": item, "listId": e.list, "text": "Butter", "productId": butter, "qty": "1", "unit": "ea"})
	r := e.receipt(t, time.Now(), l)
	e.ok(t, "shopping.item.check", map[string]any{"id": item, "inventory": map[string]any{"stockItemId": stock}})
	e.save(t, r, pick(l.id, "tick", "shoppingItemId", item, "count", 5))
	e.wantStock(t, "butter", butter, "1 ea")
}

func TestReceiptSaveValidates(t *testing.T) {
	e := newEnv(t)
	butter := e.product(t, "Butter")
	l := &rline{raw: "BUTTER", product: &butter}
	r := e.receipt(t, time.Now(), l)
	for name, p := range map[string]map[string]any{
		"no lines":       {"id": r, "lines": []any{}},
		"action":         {"id": r, "lines": []any{pick(l.id, "eat")}},
		"tick item":      {"id": r, "lines": []any{pick(l.id, "tick")}},
		"amount stock":   {"id": r, "lines": []any{pick(l.id, "amount", "qty", "1", "unit", "ea")}},
		"count":          {"id": r, "lines": []any{pick(l.id, "add", "count", 0)}},
		"another's line": {"id": r, "lines": []any{pick(uuid.New(), "price")}},
		"twice":          {"id": r, "lines": []any{pick(l.id, "price"), pick(l.id, "add")}},
	} {
		if got := e.apply(t, cmd("capture.receipt.save", p)); got.Status != commands.StatusRejected {
			t.Errorf("%s: %+v", name, got)
		}
	}
	// The old way to add a receipt is refused, so an app that wasn't updated can't add ticked items twice.
	if got := e.apply(t, cmd("capture.commit", map[string]any{"id": r, "lines": []any{l.id}})); got.Status != commands.StatusRejected {
		t.Errorf("capture.commit of a receipt: %+v", got)
	}
	if st, _, _ := e.summary(t, r); st != "review" {
		t.Errorf("status %s", st)
	}
}

func ptr[T any](v T) *T { return &v }
