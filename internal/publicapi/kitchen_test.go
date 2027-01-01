package publicapi

import (
	"encoding/base64"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
)

func (h *home) stock(body string) KitchenAdded {
	h.t.Helper()
	return want[KitchenAdded](h, h.do(http.MethodPost, "/kitchen/items", body, ""), http.StatusOK)
}

func (h *home) kitchen(query string) Kitchen {
	h.t.Helper()
	return want[Kitchen](h, h.do(http.MethodGet, "/kitchen"+query, "", ""), http.StatusOK)
}

// kitchenItem finds an item by name.
func (h *home) kitchenItem(name string) KitchenItem {
	h.t.Helper()
	items := h.kitchen("").Items
	i := slices.IndexFunc(items, func(i KitchenItem) bool { return i.Name == name })
	if i < 0 {
		h.t.Fatalf("no %s in %+v", name, items)
	}
	return items[i]
}

func inDays(n int) string {
	t, _ := time.Parse(time.DateOnly, today())
	return t.AddDate(0, 0, n).Format(time.DateOnly)
}

func TestAddToKitchen(t *testing.T) {
	h := newHome(t)
	rice := h.product("Rice", "rice")
	got := h.stock(`{"text": "2 l milk use by tomorrow, almost out of rice, frozen peas, half a bottle of olive oil"}`)
	equal(t, "added", got.Added, []string{"Milk", "Rice", "Peas", "Olive oil"})
	equal(t, "say", got.Say, "Added milk, rice, peas and olive oil to the kitchen.")
	if i := h.kitchenItem("Milk"); i.AmountKind != KitchenItemAmountKindExact || *i.Amount != "2" || *i.Unit != "l" || *i.Place != PlaceFridge ||
		i.ExpiresOn.String() != inDays(1) || *i.ExpiryKind != KitchenItemExpiryKindUseBy {
		t.Errorf("milk = %+v", i)
	}
	if i := h.kitchenItem("Rice"); i.AmountKind != KitchenItemAmountKindLevel || *i.Level != LevelAlmostOut || *i.Place != PlacePantry {
		t.Errorf("rice = %+v", i)
	}
	if i := h.kitchenItem("Peas"); *i.Place != PlaceFreezer || *i.Level != LevelFull || i.Location == nil || *i.ExpiryKind != KitchenItemExpiryKindEstimated {
		t.Errorf("peas = %+v", i)
	}
	if got := h.scan(`SELECT count(*) FROM product WHERE household_id = $1 AND (name <> 'Rice' OR id = $2)`, h.sam.Household, rice); got != "4" {
		t.Errorf("%s products", got)
	}
	// The unbranded product of the same ingredient is the same food.
	h.exec(`UPDATE product SET name = 'Basmati' WHERE id = $1`, rice)
	equal(t, "rice", h.stock(`{"text": "rice"}`).Added, []string{"Basmati"})
	h.exec(`INSERT INTO location (id, household_id, name, kind) VALUES (gen_random_uuid(), $1, 'Cellar', 'other')`, h.sam.Household)
	h.stock(`{"items": [{"name": "Cheese", "amount": "3", "place": "other", "expires_on": "` + inDays(20) + `"}]}`)
	if i := h.kitchenItem("Cheese"); *i.Amount != "3" || *i.Unit != "ea" || *i.Location != "Cellar" || i.ExpiresOn.String() != inDays(20) || *i.ExpiryKind != KitchenItemExpiryKindBestBefore {
		t.Errorf("cheese = %+v %s", i, *i.ExpiryKind)
	}
}

func TestKitchenRefusals(t *testing.T) {
	h := newHome(t)
	h.exec(`UPDATE location SET deleted_at = now() WHERE household_id = $1 AND kind = 'other'`, h.sam.Household)
	for body, code := range map[string]string{
		`{"items": [{"name": "Figs", "place": "other"}]}`:                 "no_place",
		`{"items": [{"name": "Figs", "unit": "kg"}]}`:                     "invalid_value",
		`{"items": [{"name": "Figs", "expires_on": "1999-01-01"}]}`:       "invalid_value",
		`{"items": [{"name": "Kiwis"}, {"name": "Figs", "amount": "0"}]}`: "invalid_value",
		`{"text": "!"}`: "nothing_to_add",
		`{"items": [{"name": "Kiwis"}, {"name": "Figs", "amount": "1", "unit": "x"}]}`: "invalid_value",
	} {
		problem(t, h.do(http.MethodPost, "/kitchen/items", body, ""), http.StatusUnprocessableEntity, code)
	}
	problem(t, h.do(http.MethodPost, "/kitchen/items", `{"items": [{"name": "Figs", "expires_on": "soon"}]}`, ""), http.StatusBadRequest, "bad_request")
	if n := len(h.kitchen("").Items); n != 0 {
		t.Errorf("%d items after refusals", n)
	}
	h.exec(`UPDATE location SET deleted_at = now() WHERE household_id = $1`, h.sam.Household)
	problem(t, h.do(http.MethodPost, "/kitchen/items", `{"text": "figs"}`, ""), http.StatusUnprocessableEntity, "no_place")
}

func TestKitchenQueries(t *testing.T) {
	h := newHome(t)
	h.stock(`{"items": [
		{"name": "Crème fraîche", "place": "fridge", "expires_on": "` + inDays(2) + `"},
		{"name": "Ham", "place": "fridge", "expires_on": "` + inDays(-1) + `"},
		{"name": "Ice cream", "place": "freezer", "expires_on": "` + inDays(90) + `"},
		{"name": "Detergent", "place": "pantry"}]}`)
	h.exec(`UPDATE stock_item SET expires_on = NULL, expiry_kind = 'none' WHERE product_id = (SELECT id FROM product WHERE name = 'Detergent')`)
	h.exec(`UPDATE stock_item SET low = true WHERE product_id = (SELECT id FROM product WHERE name = 'Ham')`)
	h.exec(`UPDATE product SET brand = 'Näturel' WHERE name = 'Ice cream'`)
	for query, names := range map[string][]string{
		"":                  {"Ham", "Crème fraîche", "Ice cream", "Detergent"},
		"?q=CREME":          {"Crème fraîche"},
		"?q=naturel":        {"Ice cream"},
		"?q=%25":            {},
		"?place=fridge":     {"Ham", "Crème fraîche"},
		"?expires_within=0": {"Ham"},
		"?expires_within=2": {"Ham", "Crème fraîche"},
		"?low=true":         {"Ham"},
		"?low=false&q=cre":  {"Crème fraîche", "Ice cream"},
	} {
		got := []string{}
		for _, i := range h.kitchen(query).Items {
			got = append(got, i.Name)
		}
		equal(t, query, got, names)
	}

	var all []string
	cursor := ""
	for range 10 {
		page := h.kitchen("?limit=1" + cursor)
		for _, i := range page.Items {
			all = append(all, i.Name)
		}
		if page.NextCursor == nil {
			break
		}
		cursor = "&cursor=" + *page.NextCursor
	}
	equal(t, "pages", all, []string{"Ham", "Crème fraîche", "Ice cream", "Detergent"})
	for _, query := range []string{"?cursor=x", "?cursor=aW5maW5pdHk", "?q=%ff", "?cursor=" + base64.RawURLEncoding.EncodeToString([]byte("0000-01-01 "+uuid.NewString())), "?q=%00"} {
		problem(t, h.do(http.MethodGet, "/kitchen"+query, "", ""), http.StatusUnprocessableEntity, "invalid_value")
	}
	for _, query := range []string{"?limit=501", "?place=attic", "?expires_within=-1", "?low=maybe"} {
		if p := problem(t, h.do(http.MethodGet, "/kitchen"+query, "", ""), http.StatusBadRequest, "bad_request"); query != "?low=maybe" && p.Detail == nil {
			t.Errorf("%s: no detail", query)
		}
	}
}

func TestUpdateStock(t *testing.T) {
	h := newHome(t)
	id := h.stock(`{"items": [{"name": "Milk", "amount": "2", "unit": "l"}]}`).Items[0].Id
	path := "/kitchen/items/" + id.String()
	last := func() string {
		return h.scan(`SELECT kind || ' ' || coalesce(trim_scale(delta)::text, '-') || ' ' || coalesce(reason, '-') FROM stock_event WHERE stock_item_id = $1 ORDER BY rev DESC LIMIT 1`, id)
	}
	for _, c := range []struct {
		body, want, event string
	}{
		{`{"amount": "1.5"}`, "exact 1.5 l", "adjust -0.5 -"}, // the app's "set the amount"
		{`{"amount": "1", "unit": "litre"}`, "exact 1 l", "adjust -0.5 -"},
		{`{"amount": "750", "unit": "ml"}`, "exact 750 ml", "adjust - edit"},
		{`{"level": "half"}`, "level half", "adjust - edit"},
		{`{"level": "low"}`, "level low", "adjust - low"},
		{`{"portions": 4}`, "portions 4", "adjust - edit"},
		{`{"portions": 3}`, "portions 3", "adjust -1 -"},
		{`{"amount": "2"}`, "exact 2 ea", "adjust - edit"},
		{`{"low": true}`, "exact 2 ea low", "low - marked"},
		{`{"low": true}`, "exact 2 ea low", "low - marked"},
		{`{"low": false}`, "exact 2 ea", "low - cleared"},
	} {
		want[any](h, h.do(http.MethodPatch, path, c.body, ""), http.StatusNoContent)
		got := h.scan(`SELECT concat_ws(' ', amount_kind, trim_scale(quantity)::text, unit, portions, level, CASE WHEN low THEN 'low' END) FROM stock_item WHERE id = $1`, id)
		if got != c.want || last() != c.event {
			t.Errorf("%s: %s (%s), want %s (%s)", c.body, got, last(), c.want, c.event)
		}
	}
	if got := h.scan(`SELECT count(*) FROM stock_event WHERE stock_item_id = $1 AND kind = 'low'`, id); got != "2" {
		t.Errorf("%s low events", got)
	}
	for _, body := range []string{
		`{"amount": "1", "low": true}`, `{"unit": "l"}`, `{"used_up": false}`, `{"level": "half", "unit": "l"}`, `{"amount": "1", "unit": "barrel"}`,
	} {
		problem(t, h.do(http.MethodPatch, path, body, ""), http.StatusUnprocessableEntity, "invalid_value")
	}
	for _, body := range []string{`{"amount": "0", "unit": "kg"}`, `{"amount": "0"}`, `{"portions": 0}`} {
		gone := h.stock(`{"items": [{"name": "Milk", "amount": "2", "unit": "l"}]}`).Items[0].Id.String()
		want[any](h, h.do(http.MethodPatch, "/kitchen/items/"+gone, body, ""), http.StatusNoContent)
		problem(t, h.do(http.MethodPatch, "/kitchen/items/"+gone, `{"used_up": true}`, ""), http.StatusNotFound, "not_found")
	}
	want[any](h, h.do(http.MethodPatch, path, `{"used_up": true}`, ""), http.StatusNoContent)
	equal(t, "used up", last(), "consume -2 used_up")
	problem(t, h.do(http.MethodPatch, path, `{"used_up": true}`, ""), http.StatusNotFound, "not_found")
	problem(t, h.do(http.MethodPatch, "/kitchen/items/"+uuid.NewString(), `{"low": true}`, ""), http.StatusNotFound, "not_found")
	if n := len(h.kitchen("").Items); n != 0 {
		t.Errorf("%d items left", n)
	}
}
