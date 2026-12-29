package meals_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/meals"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

type fakeLLM struct {
	reply string
	err   error
	reqs  []llm.Request
}

func (f *fakeLLM) Complete(_ context.Context, req llm.Request) (llm.Response, error) {
	f.reqs = append(f.reqs, req)
	if f.err != nil {
		return llm.Response{}, f.err
	}
	return llm.Response{JSON: json.RawMessage(f.reply), Provider: "fake"}, nil
}

func (f *fakeLLM) sent() string { return f.reqs[len(f.reqs)-1].Messages[1].Text }

func setup(t *testing.T, reply string) (*meals.Assistant, *fakeLLM, uuid.UUID) {
	t.Helper()
	pool := testdb.New(t)
	if err := catalog.Seed(t.Context(), pool); err != nil {
		t.Fatal(err)
	}
	var hh uuid.UUID
	if err := pool.QueryRow(t.Context(), `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Home') RETURNING id`).Scan(&hh); err != nil {
		t.Fatal(err)
	}
	f := &fakeLLM{reply: reply}
	return &meals.Assistant{Pool: pool, LLM: f, Res: resolve.Resolver{}}, f, hh
}

func TestKeyItemsAreResolvedWithoutStaplesOrRepeats(t *testing.T) {
	a, f, hh := setup(t, `{"items": ["cheddar", "salt", "Cheddar", " ", "zzyzx", "milk", "butter", "flour", "onion", "bread"]}`)
	got, err := a.KeyItems(t.Context(), hh, "  Mac and   Cheese ")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, i := range got {
		names = append(names, i.Name)
	}
	if want := []string{"cheddar", "zzyzx", "milk", "butter", "flour", "onion"}; !slices.Equal(names, want) {
		t.Fatalf("items %q, want %q", names, want)
	}
	if got[0].IngredientID == nil || got[1].IngredientID != nil {
		t.Fatalf("resolution %+v", got[:2])
	}
	if f.sent() != `{"meal":"mac and cheese"}` {
		t.Fatalf("sent %s", f.sent())
	}
}

func TestRecipesGivesTwoVersionsOrOneOfTheDescription(t *testing.T) {
	one := `{"title": "Quick mac", "subtitle": "one pan", "servings": 4, "total_minutes": 25, "ingredients": ["250 g macaroni"], "steps": ["Boil."]}`
	bad := `{"title": "", "subtitle": "", "servings": 0, "total_minutes": 0, "ingredients": [], "steps": []}`
	a, f, hh := setup(t, `{"recipes": [`+bad+`,`+one+`,`+one+`,`+one+`]}`)
	got, err := a.Recipes(t.Context(), hh, "Mac and cheese", []string{"pasta", "cheddar"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Title != "Quick mac" || *got[0].TotalMinutes != 25 {
		t.Fatalf("drafts %+v", got)
	}
	if f.sent() != `{"meal":"Mac and cheese","key_items":["cheddar","pasta"]}` {
		t.Fatalf("sent %s", f.sent())
	}
	got, err = a.Recipes(t.Context(), hh, "Mac and cheese", nil, "Boil it, bake it.")
	if err != nil || len(got) != 1 {
		t.Fatalf("described: %d drafts, %v", len(got), err)
	}
}

func TestLimitsAndUnavailable(t *testing.T) {
	a, f, hh := setup(t, `not json`)
	if _, err := a.KeyItems(t.Context(), hh, "Soup"); !errors.Is(err, llm.ErrBadOutput) {
		t.Fatalf("bad output: %v", err)
	}
	f.err = llm.ErrUnavailable
	if _, err := a.Recipes(t.Context(), hh, "Soup", nil, ""); !errors.Is(err, llm.ErrUnavailable) {
		t.Fatalf("unavailable: %v", err)
	}
	calls := len(f.reqs)
	for _, name := range []string{"", strings.Repeat("a", 121)} {
		if _, err := a.KeyItems(t.Context(), hh, name); !errors.Is(err, meals.ErrInvalid) {
			t.Fatalf("name %q: %v", name, err)
		}
	}
	if _, err := a.Recipes(t.Context(), hh, "Soup", nil, strings.Repeat("a", 2001)); !errors.Is(err, meals.ErrInvalid) {
		t.Fatalf("long description: %v", err)
	}
	if len(f.reqs) != calls {
		t.Fatal("invalid input reached the model")
	}
}
