package shopping_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

func TestPutAwayDefaultsAndNoExpiry(t *testing.T) {
	e := newEnv(t)
	locs := map[string]uuid.UUID{}
	rows, err := e.pool.Query(t.Context(), `SELECT kind, id FROM location WHERE household_id = $1`, e.hh)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var k string
		var id uuid.UUID
		if err := rows.Scan(&k, &id); err != nil {
			t.Fatal(err)
		}
		locs[k] = id
	}
	rows.Close()
	ing := func(slug string) uuid.UUID {
		var id uuid.UUID
		if err := e.pool.QueryRow(t.Context(), `SELECT id FROM ingredient WHERE household_id IS NULL AND slug = $1`, slug).Scan(&id); err != nil {
			t.Fatal(slug, err)
		}
		return id
	}
	product := func(name, slug string) uuid.UUID {
		id := uuid.New()
		e.mustDo(t, "catalog.product.create", map[string]any{"id": id, "name": name, "ingredientId": ing(slug)})
		return id
	}
	type got struct {
		loc  uuid.UUID
		kind *string
		on   *time.Time
	}
	putAway := func(p uuid.UUID, move map[string]any) got {
		t.Helper()
		id := e.addItem(t, map[string]any{"text": "x", "productId": p})
		stock := uuid.New()
		move["stockItemId"] = stock
		e.mustDo(t, "shopping.item.check", map[string]any{"id": id, "inventory": move})
		var g got
		if err := e.pool.QueryRow(t.Context(), `SELECT location_id, expiry_kind, expires_on FROM stock_item WHERE id = $1`, stock).Scan(&g.loc, &g.kind, &g.on); err != nil {
			t.Fatal(err)
		}
		return g
	}

	// A product linked to rice goes where rice goes, though its own name says nothing.
	rice := product("برنج", "rice")
	if g := putAway(rice, map[string]any{}); g.loc != locs["pantry"] {
		t.Fatalf("rice went to %v, want the pantry", g.loc)
	}
	// The user's own pick wins next time; another user still gets the default.
	putAway(rice, map[string]any{"locationId": locs["fridge"]})
	if g := putAway(rice, map[string]any{}); g.loc != locs["fridge"] {
		t.Fatalf("rice went to %v, want the fridge picked last time", g.loc)
	}
	me := e.ctx
	e.ctx = identity.WithPrincipal(t.Context(), &identity.Principal{UserID: uuid.New(), Status: identity.StatusActive, HouseholdID: e.hh})
	if g := putAway(rice, map[string]any{}); g.loc != locs["pantry"] {
		t.Fatalf("another user's rice went to %v, want the pantry", g.loc)
	}
	e.ctx = me

	// Detergent doesn't expire: no estimate, kind none.
	tide := product("Tide", "laundry-detergent")
	if g := putAway(tide, map[string]any{"locationId": locs["pantry"]}); g.on != nil || deref(g.kind) != "none" {
		t.Fatalf("detergent: expires %v kind %v", g.on, deref(g.kind))
	}

	// Saying an item doesn't expire teaches its product.
	milk := product("Milk", "milk")
	if g := putAway(milk, map[string]any{"expiryKind": "none"}); g.on != nil || deref(g.kind) != "none" {
		t.Fatalf("milk: expires %v kind %v", g.on, deref(g.kind))
	}
	if g := putAway(milk, map[string]any{}); g.on != nil || deref(g.kind) != "none" {
		t.Fatalf("milk again: expires %v kind %v", g.on, deref(g.kind))
	}
	bad := e.addItem(t, map[string]any{"text": "y"})
	if r := e.do(t, "shopping.item.check", map[string]any{"id": bad, "inventory": map[string]any{
		"stockItemId": uuid.New(), "expiryKind": "none", "expiresOn": "2027-01-01",
	}}); r.Status != commands.StatusRejected {
		t.Fatalf("a date and no expiry: %+v", r)
	}
}
