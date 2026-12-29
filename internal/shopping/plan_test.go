package shopping_test

import (
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/commands"
)

type planRow struct {
	qty, unit *string
	managed   bool
	deleted   bool
	entries   []uuid.UUID
}

func (e *env) planRow(t *testing.T, id uuid.UUID) planRow {
	t.Helper()
	var r planRow
	if err := e.pool.QueryRow(t.Context(), `SELECT qty::text, unit, plan_managed, deleted_at IS NOT NULL, plan_entry_ids
		FROM shopping_item WHERE id = $1`, id).Scan(&r.qty, &r.unit, &r.managed, &r.deleted, &r.entries); err != nil {
		t.Fatal(err)
	}
	return r
}

func (e *env) entry(t *testing.T) uuid.UUID {
	t.Helper()
	id := uuid.New()
	if _, err := e.pool.Exec(t.Context(), `WITH r AS (INSERT INTO recipe (id, household_id, title) VALUES (gen_random_uuid(), $2, 'Curry') RETURNING id)
		INSERT INTO plan_entry (id, household_id, date, slot, kind, title, recipe_id, people)
		SELECT $1, $2, '2026-01-10', 'dinner', 'cook', 'Curry', id, 2 FROM r`, id, e.hh); err != nil {
		t.Fatal(err)
	}
	return id
}

func (e *env) declined(t *testing.T, entry uuid.UUID) []string {
	t.Helper()
	var keys []string
	if err := e.pool.QueryRow(t.Context(), `SELECT declined_keys FROM plan_entry WHERE id = $1`, entry).Scan(&keys); err != nil {
		t.Fatal(err)
	}
	return keys
}

func planAdd(id uuid.UUID, name, qty string, entries ...uuid.UUID) map[string]any {
	return map[string]any{
		"id": id, "text": name, "productId": uuid.New(), "qty": qty, "unit": "ea",
		"planKey": "n:" + name, "planEntryIds": entries, "planManaged": true,
	}
}

func (e *env) apply(t *testing.T, p map[string]any) {
	t.Helper()
	p["listId"] = e.list
	e.mustDo(t, "plan.list.apply", p)
}

func TestPlanApplyTwoPhonesMakeOneRow(t *testing.T) {
	e := newEnv(t)
	entry := e.entry(t)
	first, second := uuid.New(), uuid.New()
	e.apply(t, map[string]any{"adds": []any{planAdd(first, "leek", "2", entry)}})
	e.apply(t, map[string]any{"adds": []any{planAdd(second, "leek", "3", entry)}})

	var n int
	if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM shopping_item WHERE household_id = $1 AND deleted_at IS NULL`, e.hh).Scan(&n); err != nil {
		t.Fatal(err)
	}
	r := e.planRow(t, first)
	if n != 1 || *r.qty != "3" || !r.managed || !slices.Equal(r.entries, []uuid.UUID{entry}) {
		t.Fatalf("n = %d, row %+v", n, r)
	}
	// An add without an amount keeps the row's.
	bare := planAdd(uuid.New(), "leek", "1", entry)
	delete(bare, "qty")
	delete(bare, "unit")
	e.apply(t, map[string]any{"adds": []any{bare}})
	if r := e.planRow(t, first); *r.qty != "3" || *r.unit != "ea" {
		t.Fatalf("amount lost: %+v", r)
	}
	// The same key on a row someone edited: its amount is theirs.
	e.mustDo(t, "shopping.item.update", map[string]any{"id": first, "qty": "5"})
	other := e.entry(t)
	e.apply(t, map[string]any{"adds": []any{planAdd(uuid.New(), "leek", "1", entry, other)}})
	if r := e.planRow(t, first); *r.qty != "5" || r.managed || len(r.entries) != 2 {
		t.Fatalf("edited row %+v", r)
	}
}

// Nothing ticked, added or edited by a person is changed or removed by the plan.
func TestPlanApplyLeavesPeoplesRowsAlone(t *testing.T) {
	e := newEnv(t)
	entry := e.entry(t)
	ids := map[string]uuid.UUID{}
	adds := []any{}
	for _, name := range []string{"ticked", "edited", "kept", "mine"} {
		ids[name] = uuid.New()
		adds = append(adds, planAdd(ids[name], name, "2", entry))
	}
	e.apply(t, map[string]any{"adds": adds})
	hand := e.addItem(t, map[string]any{"text": "bread", "qty": "1"})
	e.mustDo(t, "shopping.item.check", map[string]any{"id": ids["ticked"]})
	e.mustDo(t, "shopping.item.update", map[string]any{"id": ids["edited"], "qty": "4"})
	e.apply(t, map[string]any{"changes": []any{map[string]any{"id": ids["kept"], "planManaged": false}}})
	// A note or a store isn't taking the row over.
	e.mustDo(t, "shopping.item.update", map[string]any{"id": ids["mine"], "note": "ripe ones"})

	changes, removes := []any{}, []any{hand}
	for _, id := range []uuid.UUID{ids["ticked"], ids["edited"], ids["kept"], hand} {
		changes = append(changes, map[string]any{"id": id, "qty": "9", "unit": "kg", "planEntryIds": []uuid.UUID{}})
		removes = append(removes, id)
	}
	e.apply(t, map[string]any{"changes": changes, "removes": removes})

	for name, want := range map[string]string{"ticked": "2", "edited": "4", "kept": "2"} {
		if r := e.planRow(t, ids[name]); r.deleted || *r.qty != want {
			t.Fatalf("%s: %+v qty %v", name, r, *r.qty)
		}
	}
	if r := e.planRow(t, hand); r.deleted || *r.qty != "1" {
		t.Fatalf("hand-added: %+v", r)
	}
	if r := e.planRow(t, ids["mine"]); !r.managed {
		t.Fatal("a note unmanaged the row")
	}

	e.apply(t, map[string]any{
		"changes": []any{map[string]any{"id": ids["mine"], "qty": "3", "unit": "ea", "planEntryIds": []uuid.UUID{entry}}},
	})
	if r := e.planRow(t, ids["mine"]); *r.qty != "3" || !r.managed {
		t.Fatalf("plan row not changed: %+v", r)
	}
	e.apply(t, map[string]any{"removes": []any{ids["mine"]}})
	if !e.planRow(t, ids["mine"]).deleted || len(e.declined(t, entry)) != 0 {
		t.Fatal("remove should delete and decline nothing")
	}
}

func TestPlanDeclines(t *testing.T) {
	e := newEnv(t)
	entry := e.entry(t)
	a, b := uuid.New(), uuid.New()
	e.apply(t, map[string]any{"adds": []any{planAdd(a, "leek", "2", entry), planAdd(b, "kale", "1", entry)}})

	e.mustDo(t, "shopping.item.delete", map[string]any{"id": a})
	e.mustDo(t, "shopping.item.delete", map[string]any{"id": a})
	if got := e.declined(t, entry); !slices.Equal(got, []string{"n:leek"}) {
		t.Fatalf("declined %v", got)
	}
	// A ticked row leaving the list (put away) declines nothing.
	e.mustDo(t, "shopping.item.check", map[string]any{"id": b})
	e.mustDo(t, "shopping.item.delete", map[string]any{"id": b})
	if got := e.declined(t, entry); !slices.Equal(got, []string{"n:leek"}) {
		t.Fatalf("declined %v", got)
	}
	// Undo: adding with the plan key clears it.
	e.addItem(t, map[string]any{"text": "leek", "origin": "plan", "planKey": "n:leek", "planEntryIds": []uuid.UUID{entry}, "planManaged": true})
	if got := e.declined(t, entry); len(got) != 0 {
		t.Fatalf("declined %v", got)
	}
	e.apply(t, map[string]any{"declines": []any{map[string]any{"entryId": entry, "keys": []string{"n:miso"}}}})
	if got := e.declined(t, entry); !slices.Equal(got, []string{"n:miso"}) {
		t.Fatalf("declined %v", got)
	}
}

func TestPlanApplyChecksReferences(t *testing.T) {
	e, other := newEnv(t), newEnv(t)
	entry := e.entry(t)
	// Another household in the same database.
	var theirs uuid.UUID
	if err := e.pool.QueryRow(t.Context(), `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Other') RETURNING id`).Scan(&other.hh); err != nil {
		t.Fatal(err)
	}
	other.pool, other.svc = e.pool, e.svc
	theirs = other.entry(t)

	for name, p := range map[string]map[string]any{
		"their entry":  {"adds": []any{planAdd(uuid.New(), "leek", "1", theirs)}},
		"their list":   {"listId": uuid.New()},
		"their line":   {"declines": []any{map[string]any{"entryId": theirs, "keys": []string{"n:x"}}}},
		"their change": {"changes": []any{map[string]any{"id": uuid.New(), "planEntryIds": []uuid.UUID{theirs}}}},
	} {
		if _, ok := p["listId"]; !ok {
			p["listId"] = e.list
		}
		if r := e.do(t, "plan.list.apply", p); r.Status != commands.StatusRejected {
			t.Fatalf("%s: %+v", name, r)
		}
	}
	// Rows and entries that are gone are skipped, not rejected.
	e.apply(t, map[string]any{
		"changes":  []any{map[string]any{"id": uuid.New(), "qty": "1"}},
		"removes":  []any{uuid.New()},
		"declines": []any{map[string]any{"entryId": uuid.New(), "keys": []string{}}},
		"adds":     []any{planAdd(uuid.New(), "leek", "1", entry, uuid.New())},
	})
}
