package discover

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/recipes"
	"github.com/a-jay98/stockpot/internal/recipes/lines"
	"github.com/a-jay98/stockpot/internal/syncdb"
)

func TestConvertItem(t *testing.T) {
	stock, spice := uuid.New(), uuid.New()
	slugs := map[string]uuid.UUID{"broth": stock, "spice": spice}
	for _, c := range []struct {
		src, want string
		it        convItem
	}{
		{"1 Red Onions, small finely diced", "1 red onion, small, finely diced", convItem{Qty: "1", Name: "red onion", Note: "small, finely diced"}},
		{"1 ½ l Vegetable Stock", "1.5 l vegetable stock", convItem{Qty: "1.5", Unit: "l", Name: "vegetable stock"}},
		{"Juice of half Lemon", "0.5 lemon, juice", convItem{Qty: "0.5", Name: "lemon", Note: "juice"}},
		{"Ginger, 1 inch", "1 ginger, 1 inch piece", convItem{Qty: "1", Name: "ginger", Note: "1 inch piece"}},
		{"2 x 400g tins Chickpeas", "2 can chickpeas, 400 g each", convItem{Qty: "2", Unit: "can", Name: "chickpeas", Note: "400 g each"}},
		// Stated amounts stay, whatever the answer says.
		{"225 g Butter, 8oz", "225 g Butter, 8oz", convItem{Qty: "250", Unit: "g", Name: "butter"}},
		{"225 g Butter, 8oz", "225 g Butter, 8oz", convItem{Qty: "8", Unit: "oz", Name: "butter"}},
		{"4 Eggs", "4 Eggs", convItem{Qty: "3", Name: "eggs"}},
		{"4 Eggs", "4 Eggs", convItem{Name: "eggs"}},
		// None are made up.
		{"Salt, to taste", "Salt, to taste", convItem{Qty: "1", Unit: "tsp", Name: "salt"}},
		// A line without a name is no use.
		{"3 Whole cloves", "3 Whole cloves", convItem{Qty: "3", Name: "cloves"}},
	} {
		if got := c.it.apply(Line{Raw: c.src, Name: "x"}, slugs); got.Raw != c.want {
			t.Errorf("%q with %+v = %q, want %q", c.src, c.it, got.Raw, c.want)
		}
	}
	id := uuid.New()
	src := Line{Raw: "4 Eggs", Name: "Eggs", IngredientID: &id}
	if got := (convItem{Ingredient: "nonsense", Exact: true}).apply(src, slugs); got.IngredientID != &id || got.Confidence != nil {
		t.Errorf("unknown slug: %+v", got)
	}
	if got := (convItem{Ingredient: "broth", Exact: true}).apply(src, slugs); *got.IngredientID != stock || got.match() == nil {
		t.Errorf("exact match: %+v", got)
	}
	// Only the nearest kind: an icon, but not "you have this".
	if got := (convItem{Ingredient: "spice"}).apply(src, slugs); *got.IngredientID != spice || got.match() != nil {
		t.Errorf("nearest kind: %+v", got)
	}
}

type prompt struct {
	Known   string `json:"known_ingredients"`
	Recipes []struct {
		Ref, Title  string
		Ingredients []struct {
			N    int
			Text string
		}
		Method []string
	}
}

// fakeLLM answers every recipe with 4 portions in 30 minutes, "tidy" names
// and, for every line, the ingredient broth.
type fakeLLM struct {
	t       *testing.T
	prompts []prompt
	broken  string // title of a recipe it always drops a line of
	quota   int    // calls until it runs out
}

func (f *fakeLLM) Headroom(context.Context, llm.Needs) (bool, time.Time) {
	return len(f.prompts) < f.quota, time.Time{}
}

func (f *fakeLLM) Complete(_ context.Context, req llm.Request) (llm.Response, error) {
	if req.Priority != llm.Background {
		f.t.Error("not a background request")
	}
	var p prompt
	if err := json.Unmarshal([]byte(req.Messages[1].Text), &p); err != nil {
		f.t.Fatal(err)
	}
	f.prompts = append(f.prompts, p)
	var out []conversion
	for _, r := range p.Recipes {
		c := conversion{Ref: r.Ref, Servings: 4, TotalMinutes: 30, StepMinutes: []int{20, 0}}
		for _, i := range r.Ingredients {
			c.Ingredients = append(c.Ingredients, convItem{
				N: i.N, Qty: "1", Name: "tidy " + strings.ToLower(lines.Parse(i.Text).Name), Ingredient: "broth", Exact: true,
			})
		}
		if r.Title == f.broken {
			c.Ingredients = c.Ingredients[1:]
		}
		out = append(out, c)
	}
	b, err := json.Marshal(map[string]any{"recipes": out})
	return llm.Response{JSON: b}, err
}

func (e *env) convert(t *testing.T) {
	t.Helper()
	if err := e.Convert(t.Context()); err != nil {
		t.Fatal(err)
	}
}

// save makes hh's copy of d the way recipe.create does.
func (e *env) save(t *testing.T, hh uuid.UUID, d Detail) uuid.UUID {
	t.Helper()
	id := uuid.New()
	e.exec(t, `INSERT INTO recipe (id, household_id, title, source_kind, source_url) VALUES ($1, $2, $3, 'url', $4)`, id, hh, d.Title, d.PageURL)
	e.write(t, recipes.VersionInput{RecipeID: id, Household: hh, Title: d.Title, Ingredients: d.Ingredients, Steps: d.Steps})
	return id
}

func (e *env) write(t *testing.T, in recipes.VersionInput) {
	t.Helper()
	in.ID, in.Origin = uuid.New(), recipes.OriginManual
	if err := pgx.BeginFunc(t.Context(), e.pool, func(tx pgx.Tx) error {
		if err := syncdb.LockHousehold(t.Context(), tx, in.Household); err != nil {
			return err
		}
		_, err := e.d.Writer.WriteVersion(t.Context(), tx, in)
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func (e *env) current(t *testing.T, recipe uuid.UUID) (n int, servings *int, ls []lines.Line) {
	t.Helper()
	var raw []byte
	if err := e.pool.QueryRow(t.Context(), `SELECT v.n, r.servings, v.ingredients FROM recipe r
		JOIN recipe_version v ON v.id = r.current_version_id WHERE r.id = $1`, recipe).Scan(&n, &servings, &raw); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &ls); err != nil {
		t.Fatal(err)
	}
	return n, servings, ls
}

func (e *env) byTitle(t *testing.T, hh uuid.UUID, title string) Detail {
	t.Helper()
	var id uuid.UUID
	if err := e.pool.QueryRow(t.Context(), `SELECT id FROM discover_recipe WHERE title = $1`, title).Scan(&id); err != nil {
		t.Fatal(err)
	}
	d, err := e.Get(t.Context(), hh, id)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestConvert(t *testing.T) {
	e := newEnv(t)
	e.seedMeals()
	f := &fakeLLM{t: t, broken: "Pork tacos", quota: 100}
	e.d.LLM, e.d.Writer = f, recipes.Writer{Res: resolve.Resolver{}}
	hh := e.household(t, "onion")
	e.set(t, "discover.themealdb_key", "1")
	e.set(t, "discover.per_week", 0)
	e.run(t)

	// Before: parsed and matched by rules, no portions.
	before := e.byTitle(t, hh, "Onion omelette")
	if before.Servings != nil || len(before.Lines) != 3 || before.Lines[0].IngredientID == nil || *before.Lines[0].Qty != "1" ||
		before.Lines[0].Name != "Onion" || !before.Lines[2].Staple {
		t.Fatalf("before = %+v", before)
	}
	untouched, edited := e.save(t, hh, before), e.save(t, hh, e.byTitle(t, hh, "Beef stew"))
	e.write(t, recipes.VersionInput{RecipeID: edited, Household: hh, Title: "Beef stew", Ingredients: []string{"1 Beef"}})

	e.set(t, "discover.convert_calls_per_hour", 0)
	e.convert(t)
	if len(f.prompts) != 0 {
		t.Fatal("asked while off")
	}
	e.set(t, "discover.convert_calls_per_hour", 12)
	e.convert(t)
	if len(f.prompts) != 2 || len(f.prompts[0].Recipes) != 3 || len(f.prompts[1].Recipes) != 1 {
		t.Fatalf("prompts = %+v", f.prompts)
	}
	if k := " " + f.prompts[0].Known + " "; !strings.Contains(k, " broth ") || strings.Contains(k, " shampoo ") {
		t.Fatalf("known ingredients = %s", k)
	}
	d := e.byTitle(t, hh, "Onion omelette")
	if d.Servings == nil || *d.Servings != 4 || *d.TotalMinutes != 30 || d.Ingredients[0] != "1 tidy onion" ||
		d.Lines[0].Name != "tidy onion" || *d.Lines[0].IngredientID == *before.Lines[0].IngredientID || *d.Steps[0].Minutes != 20 {
		t.Fatalf("after = %+v", d)
	}
	st, err := e.AdminStatus(t.Context())
	if err != nil || st.Sources[0].Converted != 3 {
		t.Fatalf("status = %+v, %v", st, err)
	}

	// The untouched copy gets it as version 2, its exact matches kept; the edited one stays.
	n, servings, ls := e.current(t, untouched)
	if n != 2 || servings == nil || *servings != 4 || ls[0].Raw != "1 tidy onion" || *ls[0].IngredientID != *before.Lines[0].IngredientID {
		t.Fatalf("saved copy: v%d, %v, %+v", n, servings, ls)
	}
	if n, _, ls := e.current(t, edited); n != 2 || len(ls) != 1 {
		t.Fatalf("edited copy changed: v%d %+v", n, ls)
	}

	// The broken one is tried twice more, then left as the source has it.
	for range 4 {
		e.convert(t)
	}
	if len(f.prompts) != 4 || e.byTitle(t, hh, "Pork tacos").Ingredients[0] != "1 Pork" {
		t.Fatalf("%d prompts", len(f.prompts))
	}
	if n, _, _ := e.current(t, untouched); n != 2 {
		t.Fatalf("upgraded again: v%d", n)
	}

	// A refresh keeps conversions, except of recipes that changed.
	e.meals[0]["strMeasure1"] = "2"
	e.now = e.now.Add(refreshEvery)
	e.run(t)
	if d := e.byTitle(t, hh, "Onion omelette"); d.Servings != nil || d.Ingredients[0] != "2 Onion" {
		t.Fatalf("changed recipe kept its conversion: %+v", d)
	}
	if d := e.byTitle(t, hh, "Beef stew"); d.Servings == nil {
		t.Fatal("unchanged recipe lost its conversion")
	}
	f.quota = len(f.prompts)
	e.convert(t) // no spare quota: later
	if len(f.prompts) != f.quota || e.byTitle(t, hh, "Onion omelette").Servings != nil {
		t.Fatal("asked without headroom")
	}
}
