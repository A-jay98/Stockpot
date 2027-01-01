package capture_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/capture"
	"github.com/a-jay98/stockpot/internal/commands"
)

func reopened(ls ...*rline) {
	for _, l := range ls {
		l.id = capture.ReopenedID(l.id)
	}
}

func (e *env) picks(t *testing.T, receipt uuid.UUID) map[string]any {
	t.Helper()
	_, sum, _ := e.summary(t, receipt)
	p, _ := sum["picks"].(map[string]any)
	return p
}

// Undo puts the receipt back in review with the same picks; saving it again
// adds fresh stock, as often as it takes.
func TestReceiptUndoReopensForAnotherSave(t *testing.T) {
	e := newEnv(t)
	butter, chips, gum := e.product(t, "Butter"), e.product(t, "Chips"), e.product(t, "Gum")
	item := uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": item, "listId": e.list, "text": "Butter", "productId": butter})
	lButter := &rline{raw: "BUTTER", product: &butter, count: 2, cents: 1198}
	lChips := &rline{raw: "CHIPS", product: &chips, count: 3, cents: 900}
	lGum := &rline{raw: "GUM", product: &gum, cents: 100}
	r := e.receipt(t, time.Now().Add(-time.Hour), lButter, lChips, lGum)
	for range 3 {
		e.save(t, r, pick(lButter.id, "tick", "shoppingItemId", item, "count", 2), pick(lChips.id, "add", "count", 1), pick(lGum.id, "price"))
		e.wantStock(t, "butter", butter, "2 ea")
		e.wantStock(t, "chips", chips, "1 ea")
		// A receipt can be undone long after it was saved.
		if _, err := e.pool.Exec(t.Context(), `UPDATE capture SET committed_at = now() - interval '40 days' WHERE id = $1`, r); err != nil {
			t.Fatal(err)
		}
		e.ok(t, "capture.undo", map[string]any{"id": r})
		e.ok(t, "capture.undo", map[string]any{"id": r}) // another device
		e.wantStock(t, "butter undone", butter)
		e.wantStock(t, "chips undone", chips)
		for _, p := range []uuid.UUID{butter, chips} {
			if n, _, _ := e.purchases(t, p); n != 0 {
				t.Fatalf("%d purchases left", n)
			}
		}
		reopened(lButter, lChips, lGum)
		if st, sum, _ := e.summary(t, r); st != "review" || sum["lines"] != float64(3) || sum["added"] != float64(0) {
			t.Fatalf("undone receipt %s %v", st, sum)
		}
		picks := e.picks(t, r)
		b, _ := picks[lButter.id.String()].(map[string]any)
		c, _ := picks[lChips.id.String()].(map[string]any)
		g, _ := picks[lGum.id.String()].(map[string]any)
		if len(picks) != 3 || b["action"] != "tick" || b["count"] != nil || c["action"] != "add" || c["count"] != float64(1) || g["action"] != "price" {
			t.Fatalf("picks %v", picks)
		}
		if st, items, shop := e.lineRow(t, lButter.id); st != "proposed" || len(items) != 0 || shop != nil {
			t.Fatalf("butter line %s %v %v", st, items, shop)
		}
	}
	e.ok(t, "capture.delete", map[string]any{"id": r})
}

// What was used since stays, and saving again doesn't add it twice.
func TestReceiptUndoKeepsUsedLineAdded(t *testing.T) {
	e := newEnv(t)
	butter, chips := e.product(t, "Butter"), e.product(t, "Chips")
	item := uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": item, "listId": e.list, "text": "Butter", "productId": butter})
	lButter := &rline{raw: "BUTTER", product: &butter, count: 2}
	lMore := &rline{raw: "BUTTER", product: &butter}
	lChips := &rline{raw: "CHIPS", product: &chips}
	r := e.receipt(t, time.Now(), lButter, lMore, lChips)
	e.save(t, r, pick(lButter.id, "tick", "shoppingItemId", item), pick(lMore.id, "price"), pick(lChips.id, "add"))
	e.ok(t, "inventory.stock.consume", map[string]any{"id": capture.ItemID(lButter.id), "eventId": uuid.New(), "quantity": "1", "unit": "ea"})
	e.ok(t, "capture.undo", map[string]any{"id": r})
	e.wantStock(t, "used butter", butter, "1 ea")
	e.wantStock(t, "chips", chips)
	if st, _, _ := e.lineRow(t, lButter.id); st != "added" {
		t.Fatalf("used line %s", st)
	}
	reopened(lMore, lChips)
	if shop := e.pairedItem(t, lMore.id); shop != nil {
		t.Fatal("the other butter took the used one's list item")
	}
	e.save(t, r, pick(lButter.id, "add"), pick(lMore.id, "price"), pick(lChips.id, "add"))
	e.wantStock(t, "butter after saving again", butter, "1 ea")
	e.wantStock(t, "chips after saving again", chips, "1 ea")
}

func TestReceiptUndoWithEverythingUsedIsRefused(t *testing.T) {
	e := newEnv(t)
	chips := e.product(t, "Chips")
	l := &rline{raw: "CHIPS", product: &chips, count: 2}
	r := e.receipt(t, time.Now(), l)
	e.save(t, r, pick(l.id, "add"))
	e.ok(t, "inventory.stock.consume", map[string]any{"id": capture.ItemID(l.id), "eventId": uuid.New(), "quantity": "1", "unit": "ea"})
	if got := e.apply(t, cmd("capture.undo", map[string]any{"id": r})); got.Status != commands.StatusRejected {
		t.Fatalf("undo: %+v", got)
	}
	e.wantStock(t, "chips", chips, "1 ea")
	if st, _, _ := e.summary(t, r); st != "committed" {
		t.Fatalf("status %s", st)
	}
}

// An amount can be applied, undone and applied again.
func TestReceiptAmountAgainAfterUndo(t *testing.T) {
	e := newEnv(t)
	s := tripWithReceipt(t, e, false)
	line := s.lYogurt
	for _, qty := range []string{"500", "750"} {
		e.save(t, s.receipt, pick(line, "amount", "stockItemId", s.yogurtStock, "qty", qty, "unit", "g"))
		e.wantStock(t, "yogurt", s.yogurt, qty+" g")
		e.ok(t, "capture.undo", map[string]any{"id": s.receipt})
		e.wantStock(t, "yogurt undone", s.yogurt, "2 ea")
		line = capture.ReopenedID(line)
		if p, _ := e.picks(t, s.receipt)[line.String()].(map[string]any); p["action"] != "amount" {
			t.Fatalf("pick %v", p)
		}
		if _, items, shop := e.lineRow(t, line); shop == nil || len(items) != 1 || items[0] != s.yogurtStock {
			t.Fatalf("yogurt not paired again: %v %v", items, shop)
		}
	}
}

// Receipts saved before picks were kept still come back with what was done.
func TestReceiptUndoWithoutSavedPicks(t *testing.T) {
	e := newEnv(t)
	chips, gum := e.product(t, "Chips"), e.product(t, "Gum")
	lChips, lGum := &rline{raw: "CHIPS", product: &chips}, &rline{raw: "GUM", product: &gum}
	r := e.receipt(t, time.Now(), lChips, lGum)
	e.save(t, r, pick(lChips.id, "add"), pick(lGum.id, "price"))
	if _, err := e.pool.Exec(t.Context(), `UPDATE capture SET summary = summary - 'picks' WHERE id = $1`, r); err != nil {
		t.Fatal(err)
	}
	e.ok(t, "capture.undo", map[string]any{"id": r})
	reopened(lChips, lGum)
	picks := e.picks(t, r)
	c, _ := picks[lChips.id.String()].(map[string]any)
	g, _ := picks[lGum.id.String()].(map[string]any)
	if c["action"] != "add" || g["action"] != "price" {
		t.Fatalf("picks %v", picks)
	}
}
