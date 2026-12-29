package alerts

import (
	"testing"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/plan"
	"github.com/a-jay98/stockpot/internal/settings"
)

func (e *env) run(t *testing.T, now string) {
	t.Helper()
	e.setNow(now)
	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func (e *env) thaws(t *testing.T, user uuid.UUID) (titles []string) {
	t.Helper()
	for _, n := range e.notifications(t, user) {
		if n.Kind == KindPlanThaw {
			titles = append(titles, n.Title)
		}
	}
	return titles
}

// frozen puts meat in the household's freezer and returns its product.
func (e *env) frozen(t *testing.T, hh uuid.UUID, name string) uuid.UUID {
	t.Helper()
	product := uuid.New()
	e.exec(t, `INSERT INTO product (id, household_id, name, category_id)
		VALUES ($1, $2, $3, (SELECT id FROM category WHERE slug = 'meat' AND household_id IS NULL))`, product, hh, name)
	e.exec(t, `INSERT INTO stock_item (id, household_id, product_id, location_id, quantity, unit)
		VALUES (gen_random_uuid(), $1, $2, (SELECT id FROM location WHERE household_id = $1 AND kind = 'freezer'), 1, 'pc')`,
		hh, product)
	return product
}

// meal plans a light dinner with the named key items.
func (e *env) meal(t *testing.T, hh uuid.UUID, date string, items ...string) (entry uuid.UUID) {
	t.Helper()
	keys := []map[string]string{}
	for _, n := range items {
		keys = append(keys, map[string]string{"id": uuid.NewString(), "name": n})
	}
	meal, entry := uuid.New(), uuid.New()
	e.exec(t, `INSERT INTO meal (id, household_id, name, key_items) VALUES ($1, $2, 'Curry', $3)`, meal, hh, keys)
	e.exec(t, `INSERT INTO plan_entry (id, household_id, date, slot, kind, title, meal_id, people)
		VALUES ($1, $2, $3::date, 'dinner', 'cook', 'Curry', $4, 2)`, entry, hh, date, meal)
	return entry
}

func thawEnv(t *testing.T) *env {
	t.Helper()
	e := newEnv(t)
	if err := settings.SetValue(t.Context(), e.store, plan.FlagMealPlanning, true, nil); err != nil {
		t.Fatal(err)
	}
	return e
}

func TestThawPlannedAfterTheDigest(t *testing.T) {
	e := thawEnv(t)
	u, other, off := e.user(t, "Kim"), e.user(t, "Sam"), e.user(t, "Lee")
	hh := e.household(t, "Home", u, other, off)
	if err := e.svc.SetPrefs(t.Context(), off, PrefsUpdate{ThawAlerts: ptr(false)}); err != nil {
		t.Fatal(err)
	}
	e.frozen(t, hh, "Chicken")
	e.run(t, "2026-11-27T13:00:00Z") // the 08:00 digest, nothing planned yet
	e.meal(t, hh, "2026-11-28", "Chicken", "Rice")
	for _, now := range []string{
		"2026-11-27T20:00:00Z", // 15:00
		"2026-11-27T20:15:00Z",
		"2026-11-28T04:45:00Z", // 23:45
		"2026-11-28T05:00:00Z", // midnight: the meal is today
		"2026-11-28T13:00:00Z",
	} {
		e.run(t, now)
	}
	for _, user := range []uuid.UUID{u, other} {
		if got := e.thaws(t, user); len(got) != 1 || got[0] != "Take the chicken out to thaw, for tomorrow" {
			t.Fatalf("thaw notifications %q", got)
		}
	}
	if got := e.thaws(t, off); len(got) != 0 {
		t.Fatalf("switched off, got %q", got)
	}
}

func TestThawWaitsForDigestTimeAndStopsAtMidnight(t *testing.T) {
	e := thawEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	e.frozen(t, hh, "Chicken")
	e.meal(t, hh, "2026-11-29", "Chicken")
	e.run(t, "2026-11-28T04:59:00Z") // 23:59 on the 27th: two days ahead
	e.run(t, "2026-11-28T05:00:00Z") // 00:00 on the 28th
	e.run(t, "2026-11-28T12:59:00Z") // 07:59
	if got := e.thaws(t, u); len(got) != 0 {
		t.Fatalf("too early: %q", got)
	}
	e.run(t, "2026-11-28T13:00:00Z")
	if got := e.thaws(t, u); len(got) != 1 {
		t.Fatalf("at digest time: %q", got)
	}
}

func TestThawDayWithALateDigestTime(t *testing.T) {
	// 23:30 Toronto is the latest the reminder waits for.
	if _, due := thawDay(at(t, "2026-11-28T04:30:00Z"), "23:50"); !due {
		t.Fatal("not due at 23:30")
	}
}

// The clocks change on 2026-03-08 and 2026-11-01 (Toronto).
func TestThawAcrossClockChanges(t *testing.T) {
	for _, tc := range []struct{ name, date, early, due, late string }{
		{"spring", "2026-03-08", "2026-03-07T12:59:00Z", "2026-03-07T13:00:00Z", "2026-03-08T12:00:00Z"},
		{"spring day", "2026-03-09", "2026-03-08T11:59:00Z", "2026-03-08T12:00:00Z", "2026-03-09T03:45:00Z"},
		{"autumn day", "2026-11-02", "2026-11-01T12:59:00Z", "2026-11-01T13:00:00Z", "2026-11-02T04:45:00Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := thawEnv(t)
			u := e.user(t, "Kim")
			hh := e.household(t, "Home", u)
			e.frozen(t, hh, "Chicken")
			e.meal(t, hh, tc.date, "Chicken")
			e.run(t, tc.early)
			if got := e.thaws(t, u); len(got) != 0 {
				t.Fatalf("too early: %q", got)
			}
			e.run(t, tc.due)
			e.run(t, tc.late)
			if got := e.thaws(t, u); len(got) != 1 {
				t.Fatalf("got %q", got)
			}
		})
	}
}

func TestThawSkipsCookedRecipeLinesAndFlag(t *testing.T) {
	e := thawEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	e.frozen(t, hh, "Chicken")
	e.frozen(t, hh, "Beef")
	cooked := e.meal(t, hh, "2026-11-28", "Chicken")
	e.exec(t, `INSERT INTO cook_session (id, household_id, meal_id, plan_entry_id, cooked_on, portions_made)
		SELECT gen_random_uuid(), household_id, meal_id, id, '2026-11-27', 2 FROM plan_entry WHERE id = $1`, cooked)

	// A recipe: its optional and staple lines don't count.
	recipe, version := uuid.New(), uuid.New()
	e.exec(t, `INSERT INTO recipe (id, household_id, title) VALUES ($1, $2, 'Stew')`, recipe, hh)
	e.exec(t, `INSERT INTO recipe_version (id, household_id, recipe_id, n, origin, title, ingredients)
		VALUES ($1, $2, $3, 1, 'manual', 'Stew', '[{"name": "Chicken"}, {"name": "beef"}, {"name": "Beef", "optional": true}]')`, version, hh, recipe)
	e.exec(t, `UPDATE recipe SET current_version_id = $2 WHERE id = $1`, recipe, version)
	e.exec(t, `INSERT INTO plan_entry (id, household_id, date, slot, kind, title, recipe_id, people)
		VALUES (gen_random_uuid(), $1, '2026-11-28', 'lunch', 'cook', 'Stew', $2, 2)`, hh, recipe)

	if err := settings.SetValue(t.Context(), e.store, plan.FlagMealPlanning, false, nil); err != nil {
		t.Fatal(err)
	}
	e.run(t, "2026-11-27T20:00:00Z")
	if got := e.thaws(t, u); len(got) != 0 {
		t.Fatalf("flag off: %q", got)
	}
	if err := settings.SetValue(t.Context(), e.store, plan.FlagMealPlanning, true, nil); err != nil {
		t.Fatal(err)
	}
	e.run(t, "2026-11-27T20:15:00Z")
	if got := e.thaws(t, u); len(got) != 1 || got[0] != "Take 2 things out to thaw, for tomorrow" {
		t.Fatalf("got %q", got)
	}
}
