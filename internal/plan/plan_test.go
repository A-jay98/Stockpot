package plan_test

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/plan"
	"github.com/a-jay98/stockpot/internal/syncdb"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

type obj = map[string]any

type env struct {
	pool   *pgxpool.Pool
	svc    *commands.Service
	hh     uuid.UUID
	ctx    context.Context
	recipe uuid.UUID
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testdb.New(t)
	reg := commands.NewRegistry()
	plan.Register(reg)
	return newHousehold(t, pool, commands.NewService(pool, reg))
}

func newHousehold(t *testing.T, pool *pgxpool.Pool, svc *commands.Service) *env {
	t.Helper()
	e := &env{pool: pool, svc: svc, recipe: uuid.New()}
	if err := pool.QueryRow(t.Context(), `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Home') RETURNING id`).Scan(&e.hh); err != nil {
		t.Fatal(err)
	}
	e.ctx = identity.WithPrincipal(t.Context(), &identity.Principal{UserID: uuid.New(), Status: identity.StatusActive, HouseholdID: e.hh})
	e.exec(t, `INSERT INTO recipe (id, household_id, title) VALUES ($1, $2, 'Curry')`, e.recipe, e.hh)
	return e
}

func (e *env) exec(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(t.Context(), q, args...); err != nil {
		t.Fatal(err)
	}
}

func cmd(typ string, payload any) commands.Command {
	b, _ := json.Marshal(payload)
	return commands.Command{ID: uuid.New(), Type: typ, Payload: b, ClientTime: time.Now()}
}

func (e *env) do(t *testing.T, c commands.Command) commands.Result {
	t.Helper()
	rs, err := e.svc.Apply(e.ctx, e.hh, []commands.Command{c})
	if err != nil {
		t.Fatal(err)
	}
	return rs[0]
}

// ok applies a command, then sends it again as a client retrying would.
func (e *env) ok(t *testing.T, typ string, p obj) {
	t.Helper()
	c := cmd(typ, p)
	if r := e.do(t, c); r.Status != commands.StatusApplied {
		t.Fatalf("%s: %+v %v", typ, r, r.Problem)
	}
	if r := e.do(t, c); r.Status != commands.StatusDuplicate {
		t.Fatalf("%s replayed: %+v %v", typ, r, r.Problem)
	}
}

func (e *env) rejected(t *testing.T, typ string, p obj, code string) {
	t.Helper()
	r := e.do(t, cmd(typ, p))
	if r.Status != commands.StatusRejected || r.Problem.Code != code {
		t.Fatalf("%s %v: got %+v %v, want rejected %s", typ, p, r, r.Problem, code)
	}
}

func day(offset int) string { return time.Now().UTC().AddDate(0, 0, offset).Format("2006-01-02") }

// pull is what another device of the household receives.
func (e *env) pull(t *testing.T, table string, id uuid.UUID) obj {
	t.Helper()
	store, err := syncdb.New(t.Context(), e.pool)
	if err != nil {
		t.Fatal(err)
	}
	page, err := store.Pull(t.Context(), &e.hh, 0, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range page.Rows[table] {
		var row obj
		if err := json.Unmarshal(raw, &row); err != nil {
			t.Fatal(err)
		}
		if row["id"] == id.String() {
			return row
		}
	}
	return nil
}

func want(t *testing.T, row, fields obj) {
	t.Helper()
	if row == nil {
		t.Fatalf("row missing, want %v", fields)
	}
	for k, v := range fields {
		got, _ := json.Marshal(row[k])
		exp, _ := json.Marshal(v)
		if string(got) != string(exp) {
			t.Errorf("%s = %s, want %s", k, got, exp)
		}
	}
}

func (e *env) meal(t *testing.T, name string) uuid.UUID {
	t.Helper()
	id := uuid.NewSHA1(e.hh, []byte("meal:"+name))
	e.ok(t, "meal.create", obj{"id": id, "name": name})
	return id
}

func cookEntry(id uuid.UUID, date, slot, ref string, refID uuid.UUID) obj {
	return obj{"id": id, "date": date, "slot": slot, "kind": "cook", "title": "Dinner", ref: refID, "span": 2, "people": 2}
}

func TestMeals(t *testing.T) {
	e := newEnv(t)
	id, a, b := uuid.New(), uuid.New(), uuid.New()
	e.ok(t, "meal.create", obj{"id": id, "name": " mac and cheese ", "keyItems": []obj{{"id": a, "name": "Pasta"}}})
	// The other phone made the same meal: nothing changes.
	e.ok(t, "meal.create", obj{"id": id, "name": "Mac and Cheese"})
	e.ok(t, "meal.item.add", obj{"mealId": id, "item": obj{"id": b, "name": "Cheddar"}})
	e.ok(t, "meal.item.add", obj{"mealId": id, "item": obj{"id": a, "name": "Macaroni"}})
	e.ok(t, "meal.set_recipe", obj{"mealId": id, "recipeId": e.recipe})
	want(t, e.pull(t, "meal", id), obj{
		"name": "Mac and cheese", "recipe_id": e.recipe,
		"key_items": []obj{{"id": a, "name": "Macaroni"}, {"id": b, "name": "Cheddar"}},
	})
	e.ok(t, "meal.item.remove", obj{"mealId": id, "itemId": a})
	e.ok(t, "meal.item.remove", obj{"mealId": id, "itemId": a})
	e.ok(t, "meal.set_recipe", obj{"mealId": id, "recipeId": nil})
	want(t, e.pull(t, "meal", id), obj{"recipe_id": nil, "key_items": []obj{{"id": b, "name": "Cheddar"}}})

	e.rejected(t, "meal.create", obj{"id": uuid.New(), "name": "  "}, commands.CodeInvalid)
	e.rejected(t, "meal.item.add", obj{"mealId": id, "item": obj{"id": a, "name": "x", "productId": uuid.New()}}, commands.CodeInvalid)
	e.rejected(t, "meal.set_recipe", obj{"mealId": id, "recipeId": uuid.New()}, commands.CodeGone)

	other := newHousehold(t, e.pool, e.svc)
	other.rejected(t, "meal.create", obj{"id": id, "name": "Mine"}, commands.CodeInvalid)
	other.rejected(t, "meal.item.add", obj{"mealId": id, "item": obj{"id": a, "name": "x"}}, commands.CodeGone)
	other.rejected(t, "meal.item.remove", obj{"mealId": id, "itemId": b}, commands.CodeGone)
	other.rejected(t, "meal.set_recipe", obj{"mealId": id, "recipeId": other.recipe}, commands.CodeGone)

	e.exec(t, `UPDATE meal SET deleted_at = now() WHERE id = $1`, id)
	e.rejected(t, "meal.item.add", obj{"mealId": id, "item": obj{"id": a, "name": "x"}}, commands.CodeGone)
}

func TestEntries(t *testing.T) {
	e := newEnv(t)
	meal := e.meal(t, "soup")
	id, item := uuid.New(), uuid.New()
	e.ok(t, "plan.entry.add", cookEntry(id, day(0), "dinner", "recipeId", e.recipe))
	// A live id is left as it is.
	e.ok(t, "plan.entry.add", cookEntry(id, day(3), "lunch", "mealId", meal))
	want(t, e.pull(t, "plan_entry", id), obj{
		"date": day(0), "slot": "dinner", "recipe_id": e.recipe, "meal_id": nil, "span": 2,
		"key_state": obj{}, "declined_keys": []string{},
	})

	e.ok(t, "plan.entry.update", obj{"id": id, "people": 4, "span": 3, "leftoverSlot": "lunch", "keyState": obj{item.String(): "have"}})
	e.exec(t, `UPDATE plan_entry SET declined_keys = '{n:rice}' WHERE id = $1`, id)
	want(t, e.pull(t, "plan_entry", id), obj{"people": 4, "span": 3, "leftover_slot": "lunch", "key_state": obj{item.String(): "have"}})

	// Removed and added again (Undo): back, with what was tapped and declined.
	e.ok(t, "plan.entry.remove", obj{"id": id})
	e.ok(t, "plan.entry.remove", obj{"id": id})
	e.ok(t, "plan.entry.remove", obj{"id": uuid.New()})
	e.rejected(t, "plan.entry.update", obj{"id": id, "people": 1}, commands.CodeGone)
	e.rejected(t, "plan.entry.move", obj{"id": id, "date": day(1), "slot": "lunch"}, commands.CodeGone)
	e.ok(t, "plan.entry.add", cookEntry(id, day(0), "dinner", "recipeId", e.recipe))
	want(t, e.pull(t, "plan_entry", id), obj{"people": 2, "key_state": obj{item.String(): "have"}, "declined_keys": []string{"n:rice"}})

	// Swap clears them.
	e.ok(t, "plan.entry.update", obj{"id": id, "mealId": meal, "title": "Soup", "leftoverSlot": nil})
	want(t, e.pull(t, "plan_entry", id), obj{
		"meal_id": meal, "recipe_id": nil, "title": "Soup", "leftover_slot": nil,
		"key_state": obj{}, "declined_keys": []string{},
	})
	e.ok(t, "plan.entry.update", obj{"id": id, "keyState": obj{item.String(): "need"}})
	e.ok(t, "plan.entry.update", obj{"id": id, "keyState": obj{item.String(): nil}})
	want(t, e.pull(t, "plan_entry", id), obj{"key_state": obj{}})

	e.rejected(t, "plan.entry.update", obj{"id": id, "mealId": meal}, commands.CodeInvalid)
	e.rejected(t, "plan.entry.update", obj{"id": id, "title": "x"}, commands.CodeInvalid)
	e.rejected(t, "plan.entry.update", obj{"id": id, "people": 13}, commands.CodeInvalid)
	e.rejected(t, "plan.entry.update", obj{"id": id, "keyState": obj{item.String(): "maybe"}}, commands.CodeInvalid)
}

func TestMove(t *testing.T) {
	e := newEnv(t)
	a, b := uuid.New(), uuid.New()
	e.ok(t, "plan.entry.add", cookEntry(a, day(0), "dinner", "recipeId", e.recipe))
	e.ok(t, "plan.entry.add", cookEntry(b, day(1), "lunch", "recipeId", e.recipe))
	e.ok(t, "plan.entry.move", obj{"id": a, "date": day(1), "slot": "lunch", "swapId": b})
	want(t, e.pull(t, "plan_entry", a), obj{"date": day(1), "slot": "lunch"})
	want(t, e.pull(t, "plan_entry", b), obj{"date": day(0), "slot": "dinner"})
	// A swap target that is gone doesn't stop the move.
	e.ok(t, "plan.entry.move", obj{"id": a, "date": day(2), "slot": "breakfast", "swapId": uuid.New()})
	want(t, e.pull(t, "plan_entry", a), obj{"date": day(2), "slot": "breakfast"})

	other := newHousehold(t, e.pool, e.svc)
	mine := uuid.New()
	other.ok(t, "plan.entry.add", cookEntry(mine, day(0), "dinner", "recipeId", other.recipe))
	other.ok(t, "plan.entry.move", obj{"id": mine, "date": day(1), "slot": "dinner", "swapId": b})
	want(t, e.pull(t, "plan_entry", b), obj{"date": day(0), "slot": "dinner"})
	other.rejected(t, "plan.entry.move", obj{"id": a, "date": day(1), "slot": "dinner"}, commands.CodeGone)
	other.rejected(t, "plan.entry.update", obj{"id": a, "people": 1}, commands.CodeGone)
	other.rejected(t, "plan.entry.add", cookEntry(a, day(0), "dinner", "recipeId", other.recipe), commands.CodeInvalid)
	other.ok(t, "plan.entry.remove", obj{"id": a})
	want(t, e.pull(t, "plan_entry", a), obj{"date": day(2)})
}

func TestEntryChecks(t *testing.T) {
	e := newEnv(t)
	add := func(change obj) obj {
		p := cookEntry(uuid.New(), day(0), "dinner", "recipeId", e.recipe)
		for k, v := range change {
			p[k] = v
		}
		return p
	}
	for _, c := range []obj{
		{"date": day(-70)},
		{"date": day(70)},
		{"date": "tomorrow"},
		{"slot": "snack"},
		{"span": 5},
		{"people": 0},
		{"title": " "},
		{"recipeId": nil},
		{"mealId": uuid.New()},
		{"noteKind": "takeaway"},
		{"leftoverSlot": "breakfast"},
		{"kind": "note", "recipeId": nil},
		{"kind": "note", "recipeId": nil, "noteKind": "freezer"},
	} {
		e.rejected(t, "plan.entry.add", add(c), commands.CodeInvalid)
	}
	e.rejected(t, "plan.entry.add", add(obj{"recipeId": uuid.New()}), commands.CodeGone)
	e.rejected(t, "plan.entry.add", add(obj{"recipeId": nil, "mealId": uuid.New()}), commands.CodeGone)
	e.rejected(t, "plan.entry.add", add(obj{"kind": "note", "recipeId": nil, "noteKind": "freezer", "stockItemId": uuid.New()}), commands.CodeGone)
	e.ok(t, "plan.entry.add", add(obj{"date": day(-59)}))
	id := uuid.New()
	e.ok(t, "plan.entry.add", add(obj{"id": id, "kind": "note", "recipeId": nil, "noteKind": "eating_out", "leftoverSlot": "lunch"}))
	e.ok(t, "plan.entry.update", obj{"id": id, "span": 3, "leftoverSlot": "lunch", "people": 4})
	want(t, e.pull(t, "plan_entry", id), obj{"span": 1, "leftover_slot": nil, "note_kind": "eating_out", "people": 4})
}

func TestPrefs(t *testing.T) {
	e := newEnv(t)
	e.ok(t, "plan.prefs.set", obj{"people": 3})
	want(t, e.pull(t, "plan_pref", e.hh), obj{"people": 3, "dinner_span": 2, "weekday_max_minutes": 45})
	e.ok(t, "plan.prefs.set", obj{"dinnerSpan": 1, "weekdayMaxMinutes": nil})
	want(t, e.pull(t, "plan_pref", e.hh), obj{"people": 3, "dinner_span": 1, "weekday_max_minutes": nil})
	e.rejected(t, "plan.prefs.set", obj{"people": 13}, commands.CodeInvalid)
	e.rejected(t, "plan.prefs.set", obj{"dinnerSpan": 0}, commands.CodeInvalid)
}
