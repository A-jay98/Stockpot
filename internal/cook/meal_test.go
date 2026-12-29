package cook_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/commands"
)

// count runs a SELECT count(*).
func (e *env) count(t *testing.T, q string, args ...any) int {
	t.Helper()
	var n int
	if err := e.pool.QueryRow(t.Context(), q, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func (e *env) planned(t *testing.T, field string, subject uuid.UUID) uuid.UUID {
	t.Helper()
	id := uuid.New()
	e.ok(t, "plan.entry.add", map[string]any{
		"id": id, "date": time.Now().Format("2006-01-02"), "slot": "dinner", "kind": "cook",
		"title": "Tacos", field: subject, "span": 2, "people": 2,
	})
	return id
}

func TestMealCookAndUndo(t *testing.T) {
	e := newEnv(t)
	meal := uuid.New()
	e.ok(t, "meal.create", map[string]any{"id": meal, "name": "Tacos"})
	entry := e.planned(t, "mealId", meal)
	cheese := e.add(t, "Cheddar", map[string]any{"amountKind": "exact", "quantity": "200", "unit": "g"})

	session, leftover, onList := uuid.New(), uuid.New(), uuid.New()
	p := map[string]any{
		"id": session, "mealId": meal, "planEntryId": entry,
		"cookedOn": time.Now().Format("2006-01-02"), "portionsMade": 4, "leftoverProductId": leftover,
		"finished": []any{map[string]any{"stockItemId": cheese, "eventId": uuid.New(), "toShopping": map[string]any{"id": onList, "listId": e.list}}},
		"store":    []any{map[string]any{"stockItemId": uuid.New(), "eventId": uuid.New(), "locationId": e.loc["fridge"], "portions": 2}},
	}
	c := cmd("meal.cook", p)
	for range 2 { // replayed
		if r := e.do(t, c); r.Problem != nil {
			t.Fatalf("meal.cook: %v", r.Problem)
		}
	}
	if n := e.count(t, `SELECT count(*) FROM cook_session WHERE id = $1 AND meal_id = $2 AND recipe_id IS NULL AND plan_entry_id = $3`, session, meal, entry); n != 1 {
		t.Fatalf("sessions %d", n)
	}
	if n := e.count(t, `SELECT count(*) FROM product WHERE id = $1 AND meal_id = $2 AND name = 'Leftover tacos'`, leftover, meal); n != 1 {
		t.Fatalf("leftover product %d", n)
	}
	if n := e.count(t, `SELECT count(*) FROM stock_item WHERE cook_session_id = $1 AND portions = 2 AND deleted_at IS NULL`, session); n != 1 {
		t.Fatalf("stored %d", n)
	}
	if n := e.count(t, `SELECT count(*) FROM stock_item WHERE id = $1 AND deleted_at IS NOT NULL`, cheese); n != 1 {
		t.Fatal("cheese not finished")
	}

	e.ok(t, "recipe.cook.undo", map[string]any{"id": session})
	if n := e.count(t, `SELECT count(*) FROM stock_item WHERE id = $1 AND deleted_at IS NULL`, cheese); n != 1 {
		t.Fatal("cheese not back")
	}
	if n := e.count(t, `SELECT count(*) FROM stock_item WHERE cook_session_id = $1 AND deleted_at IS NULL`, session); n != 0 {
		t.Fatal("leftovers still stored")
	}
	if n := e.count(t, `SELECT count(*) FROM shopping_item WHERE id = $1 AND deleted_at IS NULL`, onList); n != 0 {
		t.Fatal("still on the list")
	}

	// The meal's leftover product is reused; a removed entry only drops the link.
	e.ok(t, "plan.entry.remove", map[string]any{"id": entry})
	p["id"], p["leftoverProductId"], p["finished"] = uuid.New(), uuid.New(), []any{}
	p["store"] = []any{map[string]any{"stockItemId": uuid.New(), "eventId": uuid.New(), "locationId": e.loc["fridge"], "portions": 1}}
	e.ok(t, "meal.cook", p)
	if n := e.count(t, `SELECT count(*) FROM cook_session WHERE id = $1 AND plan_entry_id IS NULL AND leftover_product_id = $2`, p["id"], leftover); n != 1 {
		t.Fatal("expected no entry link and the same product")
	}

	p["id"], p["mealId"] = uuid.New(), uuid.New()
	e.rejected(t, "meal.cook", p, "gone")
}

func TestRecipeCookLinksPlanEntry(t *testing.T) {
	e := newEnv(t)
	entry := e.planned(t, "recipeId", e.recipe)
	for _, c := range []struct {
		id     uuid.UUID
		linked int
	}{{entry, 1}, {uuid.New(), 0}} {
		session := uuid.New()
		e.ok(t, "recipe.cook", map[string]any{
			"id": session, "recipeId": e.recipe, "versionId": e.version, "planEntryId": c.id,
			"cookedOn": time.Now().Format("2006-01-02"), "portionsMade": 4, "uses": []any{}, "store": []any{},
		})
		if n := e.count(t, `SELECT count(*) FROM cook_session WHERE id = $1 AND plan_entry_id IS NOT NULL`, session); n != c.linked {
			t.Fatalf("linked %d, want %d", n, c.linked)
		}
	}
}

// Stock bought off the List often has no amount; finishing it must work and undo.
func TestMealCookFinishesItemWithoutAmount(t *testing.T) {
	e := newEnv(t)
	meal, session := uuid.New(), uuid.New()
	e.ok(t, "meal.create", map[string]any{"id": meal, "name": "Toast"})
	bread := e.add(t, "Bread", map[string]any{"amountKind": "exact", "quantity": "100", "unit": "g"})
	// Put away from the List, an item has no amount.
	if _, err := e.pool.Exec(t.Context(), `UPDATE stock_item SET quantity = NULL, unit = NULL WHERE id = $1`, bread); err != nil {
		t.Fatal(err)
	}
	e.rejected(t, "inventory.stock.consume", map[string]any{"id": bread, "eventId": uuid.New(), "quantity": "1", "reason": "cook"}, commands.CodeInvalid)
	e.ok(t, "meal.cook", map[string]any{
		"id": session, "mealId": meal, "cookedOn": time.Now().Format("2006-01-02"), "portionsMade": 2,
		"finished": []any{map[string]any{"stockItemId": bread, "eventId": uuid.New()}},
		"store":    []any{},
	})
	if n := e.count(t, `SELECT count(*) FROM stock_item WHERE id = $1 AND deleted_at IS NOT NULL`, bread); n != 1 {
		t.Fatal("bread not finished")
	}
	e.ok(t, "recipe.cook.undo", map[string]any{"id": session})
	if n := e.count(t, `SELECT count(*) FROM stock_item WHERE id = $1 AND deleted_at IS NULL`, bread); n != 1 {
		t.Fatal("bread not back")
	}
}
