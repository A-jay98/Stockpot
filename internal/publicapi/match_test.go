package publicapi

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
)

// The same fixture runs in web/src/features/shopping/matching.test.ts.
type matching struct {
	Products []struct {
		ID        string    `json:"id"`
		Name      string    `json:"name"`
		Brand     *string   `json:"brand"`
		CreatedAt time.Time `json:"createdAt"`
	} `json:"products"`
	Names []struct {
		Name    string  `json:"name"`
		Product *string `json:"product"`
	} `json:"names"`
	Usual []struct {
		Note         string  `json:"note"`
		DefaultQty   *string `json:"defaultQty"`
		DefaultUnit  *string `json:"defaultUnit"`
		DefaultStore *string `json:"defaultStore"`
		Stats        []struct {
			Store *string   `json:"store"`
			Last  time.Time `json:"last"`
			Qty   string    `json:"qty"`
			Unit  string    `json:"unit"`
		} `json:"stats"`
		Want struct {
			Store *string `json:"store"`
			Qty   *string `json:"qty"`
			Unit  *string `json:"unit"`
		} `json:"want"`
	} `json:"usual"`
}

func TestMatchingFixture(t *testing.T) {
	raw, err := os.ReadFile("testdata/matching.json")
	if err != nil {
		t.Fatal(err)
	}
	var f matching
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	e := newEnv(t)
	tx, err := e.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(t.Context()) }()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	// Ids in the fixture are words.
	id := func(s string) uuid.UUID { return uuid.NewSHA1(uuid.Nil, []byte(s)) }
	ref := func(s *string) *uuid.UUID {
		if s == nil {
			return nil
		}
		u := id(*s)
		return &u
	}

	for _, p := range f.Products {
		exec(`INSERT INTO product (id, household_id, name, brand, created_at) VALUES ($1, $2, $3, $4, $5)`, id(p.ID), e.sam.Household, p.Name, p.Brand, p.CreatedAt)
	}
	products, err := loadProducts(t.Context(), tx, e.sam.Household)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range f.Names {
		var got *uuid.UUID
		if p := productNamed(products, c.Name); p != nil {
			got = &p.ID
		}
		if want := ref(c.Product); (got == nil) != (want == nil) || got != nil && *got != *want {
			t.Errorf("%q: got %v, want %v", c.Name, got, c.Product)
		}
	}

	for _, s := range []string{"a", "b"} {
		exec(`INSERT INTO store (id, household_id, name) VALUES ($1, $2, $3)`, id(s), e.sam.Household, s)
	}
	for _, c := range f.Usual {
		p := product{ID: uuid.New()}
		exec(`INSERT INTO product (id, household_id, name, default_qty, default_unit, default_store_id) VALUES ($1, $2, $3, $4::text::numeric, $5, $6)`,
			p.ID, e.sam.Household, c.Note, c.DefaultQty, c.DefaultUnit, ref(c.DefaultStore))
		for _, s := range c.Stats {
			exec(`INSERT INTO product_stat (household_id, product_id, store_id, times_bought, last_bought_at, typical_qty, typical_unit)
				VALUES ($1, $2, $3, 1, $4, $5::text::numeric, $6)`, e.sam.Household, p.ID, ref(s.Store), s.Last, s.Qty, s.Unit)
		}
		got, err := usual(t.Context(), tx, &p)
		if err != nil {
			t.Fatal(err)
		}
		str := func(s *string) string { return deref(s) }
		if str(got.Amount) != str(c.Want.Qty) || str(got.Unit) != str(c.Want.Unit) || deref(got.Store) != deref(ref(c.Want.Store)) {
			t.Errorf("%s: got %v %s %s", c.Note, got.Store, str(got.Amount), str(got.Unit))
		}
	}
}

func TestSay(t *testing.T) {
	for want, c := range map[string]struct{ added, already []string }{
		"Added eggs and bread. Milk was already on the list.": {[]string{"Eggs", "Bread"}, []string{"Milk"}},
		"Added milk.":                                            {[]string{"Milk"}, nil},
		"Added eggs, bread, rice and milk.":                      {[]string{"Eggs", "Bread", "Rice", "Milk"}, nil},
		"Added eggs, bread, rice and 5 more.":                    {[]string{"Eggs", "Bread", "Rice", "4", "5", "6", "7", "8"}, nil},
		"Milk and BBQ sauce were already on the list.":           {nil, []string{"Milk", "BBQ sauce"}},
		"Added éclairs. Öl was already on the list.":             {[]string{"Éclairs"}, []string{"Öl"}},
		"Added IKEA bags and نان. Eggs was already on the list.": {[]string{"IKEA bags", "نان"}, []string{"eggs"}},
	} {
		if got := sayAdded(c.added, c.already); got != want {
			t.Errorf("got  %q\nwant %q", got, want)
		}
	}
	r := KitchenAdditionResult{Items: []AddedItem{{Name: "Eggs"}, {Name: "Bread"}}}
	if got := r.Say(); got != "Added eggs and bread to the kitchen." {
		t.Errorf("kitchen: %q", got)
	}
}

// Every refusal is a sentence to speak, and none reads like code.
func TestRefusalsSaySomething(t *testing.T) {
	all := []refusal{badRequest, notFound, methodNotAllowed, tooLarge, invalidValue, keyReused, internal}
	for _, f := range commandRefusals {
		all = append(all, f)
	}
	for _, f := range all {
		if f.say == "" || !slices.Contains([]byte(".!?"), f.say[len(f.say)-1]) || f.status == 0 {
			t.Errorf("%+v", f)
		}
	}
}
