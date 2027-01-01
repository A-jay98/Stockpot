package publicapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/access/accesstest"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/reqctx"
	"github.com/a-jay98/stockpot/internal/syncdb"
)

// home is an env whose person has every scope, and the household things to add to.
type home struct {
	*env
	key   string
	keyID uuid.UUID
}

func newHome(t *testing.T) *home {
	t.Helper()
	e := newEnv(t)
	if err := catalog.Seed(t.Context(), e.pool); err != nil {
		t.Fatal(err)
	}
	h := &home{env: e}
	h.key, h.keyID = accesstest.Key(t, e.pool, e.sam, access.Scopes...)
	return h
}

// do sends body as JSON, with an Idempotency-Key unless it is "".
func (h *home) do(method, path, body, once string) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(h.t.Context(), method, baseURL+path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+h.key)
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if once != "" {
		r.Header.Set("Idempotency-Key", once)
	}
	rec := httptest.NewRecorder()
	h.h.ServeHTTP(rec, r)
	return rec
}

func want[T any](h *home, rec *httptest.ResponseRecorder, status int) T {
	h.t.Helper()
	var out T
	if rec.Code != status {
		h.t.Fatalf("%d %s, want %d", rec.Code, rec.Body, status)
	}
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			h.t.Fatal(err)
		}
	}
	return out
}

func (h *home) add(body string) ListAdded {
	h.t.Helper()
	return want[ListAdded](h, h.do(http.MethodPost, "/list/items", body, ""), http.StatusOK)
}

func (h *home) list(query string) []ListItem {
	h.t.Helper()
	return want[List](h, h.do(http.MethodGet, "/list"+query, "", ""), http.StatusOK).Items
}

func (h *home) patch(id uuid.UUID, body string) {
	h.t.Helper()
	want[any](h, h.do(http.MethodPatch, "/list/items/"+id.String(), body, ""), http.StatusNoContent)
}

func (h *home) scan(sql string, args ...any) string {
	h.t.Helper()
	var s string
	if err := h.pool.QueryRow(h.t.Context(), `SELECT coalesce((`+sql+`)::text, 'null')`, args...).Scan(&s); err != nil {
		h.t.Fatal(err)
	}
	return s
}

func (h *home) store(name string) uuid.UUID {
	h.t.Helper()
	id := uuid.New()
	h.exec(`INSERT INTO store (id, household_id, name) VALUES ($1, $2, $3)`, id, h.sam.Household, name)
	return id
}

// product adds one linked to the seeded ingredient slug ("" for none).
func (h *home) product(name, ingredient string) uuid.UUID {
	h.t.Helper()
	id := uuid.New()
	h.exec(`INSERT INTO product (id, household_id, name, ingredient_id, match_source, match_confidence, enrich_state)
		SELECT $1, $2, $3, (SELECT id FROM ingredient WHERE slug = $4 AND household_id IS NULL), 'rule', 1, 'done'`, id, h.sam.Household, name, ingredient)
	return id
}

// line is an item as people read it: "Milk 2 l [Costco]".
func line(i ListItem) string {
	s := i.Name
	for _, p := range []*string{i.Amount, i.Unit} {
		if p != nil {
			s += " " + *p
		}
	}
	if len(i.Stores) > 0 {
		s += " " + fmt.Sprint(i.Stores)
	}
	return s
}

func lines(items []ListItem) []string {
	out := []string{}
	for _, i := range items {
		out = append(out, line(i))
	}
	return out
}

func equal(t *testing.T, what string, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s:\n got %v\nwant %v", what, got, want)
	}
}

func TestAddText(t *testing.T) {
	h := newHome(t)
	h.add(`{"text": "milk"}`)
	got := h.add(`{"text": "milk, eggs and bread"}`)
	equal(t, "added", got.Added, []string{"Eggs", "Bread"})
	equal(t, "already", got.AlreadyOnList, []string{"Milk"})
	equal(t, "say", got.Say, "Added eggs and bread. Milk was already on the list.")
	if len(got.Items) != 2 || got.Items[0].Name != "Eggs" || got.Items[0].Id == uuid.Nil {
		t.Errorf("items = %v", got.Items)
	}
	items := h.list("")
	if len(items) != 3 || *items[0].AddedBy != "Sam" || *items[0].AddedVia != "Test key" || items[0].Ticked || items[0].Category == nil {
		t.Errorf("list = %+v", items)
	}
	// Each is linked to a product and its ingredient, as in the app.
	if n := h.scan(`SELECT count(*) FROM shopping_item s JOIN product p ON p.id = s.product_id WHERE p.ingredient_id IS NOT NULL AND s.origin = 'manual'`); n != "3" {
		t.Errorf("%s linked items", n)
	}
	// Dates, places and rough amounts are dropped; "and" inside a catalog name doesn't split.
	h.exec(`INSERT INTO ingredient (household_id, slug, name, aliases) VALUES ($1, 'grits', 'Shrimp and grits', '{}')`, h.sam.Household)
	got = h.add(`{"text": "some onions use by friday, shrimp and grits, 2 x 500 g frozen peas"}`)
	equal(t, "added", got.Added, []string{"Onions", "Shrimp and grits", "Peas"})
	if l := line(h.list("")[5]); l != "Peas 1000 g" {
		t.Errorf("peas = %q", l)
	}

	for body, code := range map[string]string{
		`{"text": ""}`:        "nothing_to_add",
		`{"text": " and , "}`: "nothing_to_add",
		`{"text": "2 kg"}`:    "nothing_to_add",
		`{}`:                  "invalid_value",
		`{"text": "milk", "items": [{"name": "Eggs"}]}`:     "invalid_value",
		`{"items": [{"name": " "}]}`:                        "invalid_value",
		`{"items": [{"name": "Figs", "unit": "barrel"}]}`:   "invalid_value",
		`{"items": [{"name": "Figs", "amount": "0"}]}`:      "invalid_value",
		`{"items": [{"name": "Figs\u0000"}]}`:               "invalid_value",
		`{"items": [{"name": "Figs", "store": "a\u0000"}]}`: "invalid_value",
		`{"items": [{"name": "Figs", "note": "a\u0000"}]}`:  "invalid_value",
		`{"items": [{"name": "Figs", "unit": "a\u0000"}]}`:  "invalid_value",
		`{"text": "figs\u0000"}`:                            "invalid_value",
		`{"items": [{"name": "Figs", "store": "Nowhere"}]}`: "unknown_store",
	} {
		problem(t, h.do(http.MethodPost, "/list/items", body, ""), http.StatusUnprocessableEntity, code)
	}
	// Also for what is on the List already.
	for _, item := range []string{`"store": "Nowhere"`, `"unit": "barrel"`, `"amount": "0"`, `"note": "a\u0000"`, `"store": "a\u0000"`} {
		if rec := h.do(http.MethodPost, "/list/items", `{"items": [{"name": "Milk", `+item+`}]}`, ""); rec.Code != http.StatusUnprocessableEntity {
			t.Errorf("milk with %s: %d %s", item, rec.Code, rec.Body)
		}
	}
	problem(t, h.do(http.MethodPost, "/list/items", `{"text": "milk\u0000"}`, ""), http.StatusUnprocessableEntity, "invalid_value")
	problem(t, h.do(http.MethodPost, "/list/items", `{"text": "`+strings.Repeat("a,", 51)+`"}`, ""), http.StatusRequestEntityTooLarge, "payload_too_large")
	problem(t, h.do(http.MethodPost, "/list/items", `{"items": [{"name": "Figs", "amount": 2}]}`, ""), http.StatusBadRequest, "bad_request")
	problem(t, h.do(http.MethodDelete, "/list/items/abc", "", ""), http.StatusBadRequest, "bad_request")
	if n := len(h.list("")); n != 6 {
		t.Errorf("%d items after refusals", n)
	}
}

// The same as useAddToList decides in the app. Keep this like its cases in
// web/src/features/shopping/shopping.test.tsx and addStore.test.tsx, and
// web/src/features/add/paste.test.ts.
func TestAddLikeTheApp(t *testing.T) {
	h := newHome(t)
	costco, walmart := h.store("Costco"), h.store("Walmart")
	mandarins := h.product("Mandarins", "mandarin")
	h.exec(`INSERT INTO product_stat (household_id, product_id, store_id, times_bought, last_bought_at, typical_qty, typical_unit)
		VALUES ($1, $2, $3, 5, now(), 2, 'lb'), ($1, $2, NULL, 5, now(), 2, 'lb')`, h.sam.Household, mandarins, costco)
	h.product("Basmati", "rice")
	h.exec(`UPDATE product SET default_store_id = $2 WHERE id = $1`, h.product("Toothpaste", "toothpaste"), walmart)
	guess := h.product("Quince", "")
	h.exec(`UPDATE product SET ingredient_id = (SELECT id FROM ingredient WHERE slug = 'rice'), match_confidence = 0.5 WHERE id = $1`, guess)
	empty := func() { h.exec(`UPDATE shopping_item SET deleted_at = now()`) }

	for name, c := range map[string]struct {
		body string
		want []string
		dup  []string
	}{
		"a known item: its usual store and amount":                       {`{"text": "mandarin"}`, []string{"Mandarins 2 lb [Costco]"}, nil},
		"the amount given, in the usual unit":                            {`{"text": "3 mandarins"}`, []string{"Mandarins 3 lb [Costco]"}, nil},
		"another unit: the usual amount doesn't fit it":                  {`{"items": [{"name": "mandarins", "unit": "bags"}]}`, []string{"Mandarins bag [Costco]"}, nil},
		"a store given beats the usual one":                              {`{"items": [{"name": "mandarins", "store": "walmart"}]}`, []string{"Mandarins 2 lb [Walmart]"}, nil},
		"the default store when never bought":                            {`{"text": "toothpaste"}`, []string{"Toothpaste 1 ea [Walmart]"}, nil},
		"part of a name is a new item":                                   {`{"text": "tooth"}`, []string{"Tooth"}, nil},
		"an item keeps its own name, not its ingredient's other product": {`{"text": "rice"}`, []string{"Rice 1 bag"}, nil},
		"a new item in the unit it is bought in":                         {`{"text": "salt"}`, []string{"Salt 1 bag"}, nil},
		"the same thing twice in one request":                            {`{"text": "figs, Figs"}`, []string{"Figs"}, []string{"Figs"}},
		"the same ingredient counts as the same thing":                   {`{"text": "basmati, rice"}`, []string{"Basmati"}, []string{"Rice"}},
		"a guessed ingredient doesn't":                                   {`{"text": "basmati, quince"}`, []string{"Basmati", "Quince"}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			defer empty()
			got := h.add(c.body)
			names := lines(h.list(""))
			for i := range names { // units bought in come from the seed: only check them where the case is about them
				if !strings.Contains(c.want[min(i, len(c.want)-1)], " ") {
					names[i], _, _ = strings.Cut(names[i], " ")
				}
			}
			equal(t, "list", names, c.want)
			if len(got.AlreadyOnList) != len(c.dup) || len(c.dup) > 0 && got.AlreadyOnList[0] != c.dup[0] {
				t.Errorf("already = %v", got.AlreadyOnList)
			}
			// Product names that were tried out don't change what the household knows.
			h.exec(`UPDATE product SET default_qty = NULL, default_unit = NULL`)
		})
	}

	// A unit picked by hand is remembered for the next time.
	h.add(`{"items": [{"name": "Mandarins", "amount": "1", "unit": "bag"}]}`)
	if got := h.scan(`SELECT default_qty || ' ' || default_unit FROM product WHERE id = $1`, mandarins); got != "1 bag" {
		t.Errorf("default = %s", got)
	}
	// Typed words never become a learned name.
	if got := h.scan(`SELECT count(*) FROM product WHERE household_id = $1 AND name = 'Mandarin'`, h.sam.Household); got != "0" {
		t.Errorf("%s products named as typed", got)
	}
	equal(t, "symbols", h.add(`{"items": [{"name": "🍎"}, {"name": "🍌"}, {"name": "a\\u0000"}]}`).Added, []string{"🍎", "🍌", `a\u0000`})
	// Ticked items are no duplicates.
	id := h.list("")[0].Id
	h.patch(id, `{"ticked": true}`)
	equal(t, "after a tick", h.add(`{"text": "mandarins"}`).Added, []string{"Mandarins"})
}

func TestUpdateAndRemove(t *testing.T) {
	h := newHome(t)
	h.store("Costco")
	h.store("Walmart")
	id := h.add(`{"items": [{"name": "Milk", "amount": "2", "unit": "litres", "store": "costco", "note": "the blue one"}]}`).Items[0].Id
	get := func() ListItem { return h.list("")[0] }
	if i := get(); line(i) != "Milk 2 l [Costco]" || *i.Note != "the blue one" {
		t.Fatalf("%s %v", line(i), i.Note)
	}
	h.patch(id, `{"amount": "3.50", "stores": ["Walmart", "Costco"]}`)
	equal(t, "amount and stores", line(get()), "Milk 3.5 l [Walmart Costco]")
	h.patch(id, `{"amount": "", "unit": "", "stores": [], "note": ""}`)
	if i := get(); line(i) != "Milk" || i.Note != nil {
		t.Errorf("cleared: %s %v", line(i), i.Note)
	}
	h.patch(id, `{"name": "Oat milk", "unit": "carton"}`)
	equal(t, "renamed", line(get()), "Oat milk carton")
	if got := h.scan(`SELECT p.name FROM shopping_item s JOIN product p ON p.id = s.product_id WHERE s.id = $1`, id); got != "Oat milk" {
		t.Errorf("product = %s", got)
	}
	h.patch(id, `{"name": "MILK"}`) // the product it was
	equal(t, "renamed to a known item", get().Name, "Milk")
	if got := h.scan(`SELECT count(*) FROM product WHERE household_id = $1`, h.sam.Household); got != "2" {
		t.Errorf("%s products", got)
	}

	path := "/list/items/" + id.String()
	h.patch(id, `{"name": "Bananas"}`)
	if i := get(); i.Category == nil {
		t.Error("renamed to a new item: no category")
	}
	h.patch(id, `{"name": "Milk"}`)

	problem(t, h.do(http.MethodPatch, path, `{"name": "milk\u0000"}`, ""), http.StatusUnprocessableEntity, "invalid_value")
	problem(t, h.do(http.MethodPatch, path, `{}`, ""), http.StatusBadRequest, "bad_request")
	problem(t, h.do(http.MethodPatch, path, `{"stores": ["Costco", "Nowhere"]}`, ""), http.StatusUnprocessableEntity, "unknown_store")
	// An edit and a tick: both or neither.
	problem(t, h.do(http.MethodPatch, path, `{"ticked": true, "note": "x", "unit": "barrel"}`, ""), http.StatusUnprocessableEntity, "invalid_value")
	if i := get(); i.Note != nil || i.Ticked {
		t.Errorf("half applied: %+v", i)
	}

	for range 2 {
		want[any](h, h.do(http.MethodDelete, path, "", ""), http.StatusNoContent)
	}
	problem(t, h.do(http.MethodPatch, path, `{"note": "x"}`, ""), http.StatusNotFound, "not_found")
	if n := len(h.list("")); n != 0 {
		t.Errorf("%d items left", n)
	}
	// Every write is audited once, as the app or key.
	if got := h.scan(`SELECT string_agg(action, ' ' ORDER BY id) FROM audit_event WHERE api_access_id = $1 AND action LIKE 'api.%'`, h.keyID); got !=
		"api.list.add api.list.update api.list.update api.list.update api.list.update api.list.update api.list.update api.list.remove api.list.remove" {
		t.Errorf("audit = %s", got)
	}
	if got := h.scan(`SELECT count(*) FROM audit_event WHERE action LIKE 'shopping.%' OR action LIKE 'catalog.%'`); got != "0" {
		t.Errorf("%s nested commands audited", got)
	}
}

// A tick through the API leaves the rows that shopping.item.check leaves
// when the app sends it.
func TestTickLikeTheApp(t *testing.T) {
	h := newHome(t)
	costco := h.store("Costco")
	rows := func(item uuid.UUID) string {
		return h.scan(`SELECT jsonb_build_object(
			'item', (SELECT to_jsonb(s) - '{id,created_at,updated_at,rev,sort,list_id,product_id,stock_item_id,checked_at,added_via,text}'::text[] FROM shopping_item s WHERE id = $1),
			'stock', (SELECT to_jsonb(k) - '{id,created_at,updated_at,rev,product_id}'::text[] FROM stock_item k JOIN shopping_item s ON s.stock_item_id = k.id WHERE s.id = $1),
			'events', (SELECT jsonb_agg(to_jsonb(e) - '{id,created_at,updated_at,rev,stock_item_id,command_id}'::text[] ORDER BY e.rev) FROM stock_event e JOIN shopping_item s ON s.stock_item_id = e.stock_item_id WHERE s.id = $1),
			'purchases', (SELECT jsonb_agg(jsonb_build_object('store', store_id, 'qty', qty, 'unit', unit)) FROM purchase WHERE shopping_item_id = $1),
			'stats', (SELECT jsonb_agg(jsonb_build_object('store', t.store_id, 'n', t.times_bought, 'qty', t.typical_qty) ORDER BY t.store_id) FROM product_stat t JOIN shopping_item s ON s.product_id = t.product_id WHERE s.id = $1))`, item)
	}
	// Two products of one ingredient, so that only the way they are ticked differs.
	h.product("Waffles", "ice-cream")
	h.product("Pancakes", "ice-cream")
	add := func(name string) uuid.UUID {
		return h.add(`{"items": [{"name": "` + name + `", "amount": "2", "unit": "box", "store": "costco"}]}`).Items[0].Id
	}
	api := add("Waffles")
	h.patch(api, `{"ticked": true}`)
	app := add("Pancakes")
	ctx := identity.WithPrincipal(reqctx.With(t.Context(), &reqctx.Info{}), &identity.Principal{UserID: h.sam.ID, Status: identity.StatusActive, HouseholdID: h.sam.Household})
	res, err := h.cmds.Apply(ctx, h.sam.Household, []commands.Command{{
		ID: uuid.New(), Type: "shopping.item.check",
		Payload: json.RawMessage(fmt.Sprintf(`{"id": %q, "inventory": {"stockItemId": %q}}`, app, uuid.New())),
	}})
	if err != nil || res[0].Status != commands.StatusApplied {
		t.Fatal(err, res)
	}
	if a, b := rows(api), rows(app); a != b || !strings.Contains(a, `"amount_kind": "exact"`) || !strings.Contains(a, costco.String()) {
		t.Errorf("rows differ:\napi %s\napp %s", a, b)
	}
	if got := h.scan(`SELECT l.kind FROM stock_item k JOIN shopping_item s ON s.stock_item_id = k.id JOIN location l ON l.id = k.location_id WHERE s.id = $1`, api); got != "freezer" {
		t.Errorf("put away in %s", got)
	}

	// Ticked items show only when asked for; ticking again changes nothing.
	if n := len(h.list("")); n != 0 {
		t.Errorf("%d open items", n)
	}
	if got := h.list("?ticked=true"); len(got) != 2 || !got[0].Ticked {
		t.Errorf("ticked = %+v", got)
	}
	before := rows(api)
	h.patch(api, `{"ticked": true}`)
	equal(t, "ticked twice", rows(api), before)

	// Unticking takes it back out of the Kitchen and forgets the purchase.
	stock := h.scan(`SELECT stock_item_id FROM shopping_item WHERE id = $1`, api)
	h.patch(api, `{"ticked": false}`)
	if got := h.scan(`SELECT count(*) FROM stock_item WHERE id = $1 AND deleted_at IS NULL`, stock); got != "0" {
		t.Error("still in the Kitchen")
	}
	if got := h.scan(`SELECT count(*) FROM purchase WHERE shopping_item_id = $1`, api); got != "0" {
		t.Error("still bought")
	}
	equal(t, "back on the List", lines(h.list("")), []string{"Waffles 2 box [Costco]"})

	// One that was used since stays ticked, and the edit sent along is undone too.
	h.exec(`INSERT INTO stock_event (id, household_id, stock_item_id, kind, delta)
		SELECT gen_random_uuid(), household_id, stock_item_id, 'consume', -1 FROM shopping_item WHERE id = $1`, app)
	problem(t, h.do(http.MethodPatch, "/list/items/"+app.String(), `{"ticked": false, "note": "x"}`, ""), http.StatusConflict, "already_used")
	// One ticked during a trip, not put away yet.
	h.exec(`UPDATE shopping_item SET checked_at = now() WHERE id = $1`, api)
	h.patch(api, `{"ticked": false}`)
	if n := len(h.list("")); n != 1 {
		t.Errorf("%d open items", n)
	}
}

func TestOnceOnly(t *testing.T) {
	h := newHome(t)
	const path, body = "/list/items", `{"text": "milk and eggs"}`
	first := h.do(http.MethodPost, path, body, "abc")
	again := h.do(http.MethodPost, path, body, "abc")
	if first.Code != http.StatusOK || first.Body.String() != again.Body.String() {
		t.Errorf("replay:\n%s\n%s", first.Body, again.Body)
	}
	if n := len(h.list("")); n != 2 {
		t.Errorf("%d items", n)
	}
	problem(t, h.do(http.MethodPost, path, `{"text": "milk"}`, "abc"), http.StatusUnprocessableEntity, "idempotency_key_reused")
	problem(t, h.do(http.MethodPost, "/kitchen/items", body, "abc"), http.StatusUnprocessableEntity, "idempotency_key_reused")
	id := h.list("")[0].Id.String()
	want[any](h, h.do(http.MethodPatch, path+"/"+id, `{"note": "x"}`, "n"), http.StatusNoContent)
	problem(t, h.do(http.MethodPatch, path+"/"+h.list("")[1].Id.String(), `{"note": "x"}`, "n"), http.StatusUnprocessableEntity, "idempotency_key_reused")

	// A refusal is remembered too, even once it would work.
	nowhere := `{"items": [{"name": "Figs", "store": "Soon"}]}`
	problem(t, h.do(http.MethodPost, path, nowhere, "r"), http.StatusUnprocessableEntity, "unknown_store")
	h.store("Soon")
	problem(t, h.do(http.MethodPost, path, nowhere, "r"), http.StatusUnprocessableEntity, "unknown_store")
	want[any](h, h.do(http.MethodPost, path, nowhere, "r2"), http.StatusOK)

	// Two at once.
	var wg sync.WaitGroup
	out := make([]string, 4)
	for i := range out {
		wg.Go(func() { out[i] = h.do(http.MethodPost, path, `{"text": "kiwis"}`, "k").Body.String() })
	}
	wg.Wait()
	for _, o := range out {
		if o != out[0] || !strings.Contains(o, `"added":["Kiwis"]`) {
			t.Errorf("at once: %v", out)
		}
	}
	// The key belongs to the app or key that sent it.
	h.key, _ = accesstest.Key(t, h.pool, h.sam, access.ScopeListAdd)
	got := want[ListAdded](h, h.do(http.MethodPost, path, `{"text": "pears"}`, "abc"), http.StatusOK)
	equal(t, "another key", got.Added, []string{"Pears"})
	problem(t, h.do(http.MethodPost, path, body, strings.Repeat("x", 201)), http.StatusRequestEntityTooLarge, "payload_too_large")
}

// Writes of one household wait for each other without holding connections:
// with all of them in use, nobody else could be served.
func TestWritesTakeTurns(t *testing.T) {
	h := newHome(t)
	busy, err := h.api.turn(t.Context(), h.sam.Household)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 3 {
		wg.Go(func() { h.do(http.MethodPost, "/list/items", `{"text": "milk"}`, "") })
	}
	for ready := 0; ready < 50; ready++ {
		if n := h.pool.Stat().AcquiredConns(); n != 0 {
			ready = 0
		}
		time.Sleep(time.Millisecond)
	}
	other, err := h.api.turn(t.Context(), uuid.New())
	if err != nil {
		t.Fatal(err)
	}
	other()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := h.api.turn(ctx, h.sam.Household); err == nil {
		t.Error("two turns at once")
	}
	if n := len(h.list("")); n != 0 {
		t.Errorf("%d items before their turn", n)
	}
	busy()
	wg.Wait()
	if n := len(h.list("")); n != 1 {
		t.Errorf("%d items", n)
	}
}

// Another household's items don't exist, and its names don't count.
func TestHouseholdsStayApart(t *testing.T) {
	h := newHome(t)
	h.store("Costco")
	id := h.add(`{"text": "milk"}`).Items[0].Id.String()
	stock := want[KitchenAdded](h, h.do(http.MethodPost, "/kitchen/items", `{"text": "rice"}`, ""), http.StatusOK).Items[0].Id.String()
	mine := h.key
	kim := accesstest.NewPerson(t, h.pool, "Kim")
	h.key, _ = accesstest.Key(t, h.pool, kim, access.Scopes...)
	problem(t, h.do(http.MethodPatch, "/list/items/"+id, `{"ticked": true}`, ""), http.StatusNotFound, "not_found")
	problem(t, h.do(http.MethodDelete, "/list/items/"+id, "", ""), http.StatusNotFound, "not_found")
	problem(t, h.do(http.MethodPatch, "/kitchen/items/"+stock, `{"used_up": true}`, ""), http.StatusNotFound, "not_found")
	problem(t, h.do(http.MethodPost, "/list/items", `{"items": [{"name": "Figs", "store": "Costco"}]}`, ""), http.StatusUnprocessableEntity, "unknown_store")
	if n := len(h.list("?ticked=true")); n != 0 {
		t.Errorf("Kim sees %d items", n)
	}
	equal(t, "Kim's own milk", h.add(`{"text": "milk"}`).Added, []string{"Milk"})
	h.key = mine
	if got := h.list(""); len(got) != 1 || *got[0].AddedBy != "Sam" {
		t.Errorf("Sam's list = %+v", got)
	}
}

// What an app adds reaches the household's other devices like anything else.
func TestAddedItemsSync(t *testing.T) {
	h := newHome(t)
	store, err := syncdb.New(t.Context(), h.pool)
	if err != nil {
		t.Fatal(err)
	}
	seen, err := store.Pull(t.Context(), &h.sam.Household, 0, 1000)
	if err != nil {
		t.Fatal(err)
	}
	id := h.add(`{"text": "milk"}`).Items[0].Id
	page, err := store.Pull(t.Context(), &h.sam.Household, seen.Next, 1000)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Rows["shopping_item"]) != 1 || len(page.Rows["product"]) != 1 {
		t.Fatalf("pulled %v", page.Rows)
	}
	var row struct {
		ID       uuid.UUID `json:"id"`
		AddedVia string    `json:"added_via"`
		AddedBy  uuid.UUID `json:"added_by"`
	}
	if err := json.Unmarshal(page.Rows["shopping_item"][0], &row); err != nil {
		t.Fatal(err)
	}
	if row.ID != id || row.AddedVia != "Test key" || row.AddedBy != h.sam.ID {
		t.Errorf("row = %+v", row)
	}
}
