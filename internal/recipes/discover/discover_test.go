package discover

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/media"
	"github.com/a-jay98/stockpot/internal/recipes/lines"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

func TestJoinMeasure(t *testing.T) {
	for _, c := range []struct{ measure, name, want string }{
		{"1 small finely diced", "Red Onions", "1 Red Onions, small finely diced"},
		{"2 tbs", "Olive Oil", "2 tbs Olive Oil"},
		{"6 tblsp ", "Milk", "6 tbsp Milk"},
		{"800g", "Black Eyed Peas", "800 g Black Eyed Peas"},
		{"3 cloves", "Garlic", "3 cloves Garlic"},
		{"2 cloves minced", "Garlic", "2 cloves Garlic, minced"},
		{"1 ½ tbsp", "Orange Blossom Water", "1 ½ tbsp Orange Blossom Water"},
		{"1 1/2 cups", "Brown Lentils", "1 1/2 cups Brown Lentils"},
		{"225g/8oz", "Butter", "225 g Butter, 8oz"},
		{"pinch", "Nutmeg", "1 pinch Nutmeg"},
		{"Bunch", "Coriander", "1 bunch Coriander"},
		{"Juice of 1", "Lime", "Juice of 1 Lime"},
		{"2 x 400g tins", "Chickpeas", "2 x 400g tins Chickpeas"},
		{"5 cm piece", "Ginger", "Ginger, 5 cm piece"},
		{"To taste", "Salt", "Salt, to taste"},
		{"to serve", "Rocket", "Rocket, for serving"},
		{"For frying", "Vegetable Oil", "Vegetable Oil, For frying"},
		{"", "Parsley", "Parsley"},
	} {
		got := joinMeasure(c.measure, c.name)
		if got != c.want {
			t.Errorf("joinMeasure(%q, %q) = %q, want %q", c.measure, c.name, got, c.want)
		}
		if p := lines.Parse(got); p.Name != c.name {
			t.Errorf("%q parses to name %q, want %q", got, p.Name, c.name)
		}
	}
}

func TestSplitSteps(t *testing.T) {
	got := splitSteps("step 1\r\nHeat the oil.\r\n\r\nSTEP 2: Add 2 onions.\r\n3. Simmer.\n4\n▢ Serve.\n180C is hot.")
	want := []string{"Heat the oil.", "Add 2 onions.", "Simmer.", "Serve.", "180C is hot."}
	texts := make([]string, 0, len(got))
	for _, s := range got {
		texts = append(texts, s.Text)
	}
	if !slices.Equal(texts, want) {
		t.Fatalf("steps = %q, want %q", texts, want)
	}
}

func meal1(id, title, category, area string, ingredients ...string) map[string]any {
	m := map[string]any{
		"idMeal": id, "strMeal": title, "strCategory": category, "strArea": area,
		"strInstructions": "Cook it.\r\nEat it.", "strMealThumb": "https://www.themealdb.com/images/" + id + ".jpg",
		"strSource": "https://example.com/" + id, "strTags": nil,
	}
	for i, ing := range ingredients {
		n := string(rune('1' + i))
		m["strIngredient"+n], m["strMeasure"+n] = ing, "1"
	}
	return m
}

type env struct {
	*Service
	pool   *pgxpool.Pool
	store  *settings.Store
	meals  []map[string]any
	paths  []string
	status int
	photos int
	now    time.Time
}

func (e *env) serve(w http.ResponseWriter, r *http.Request) {
	e.paths = append(e.paths, r.URL.Path)
	if e.status != 0 {
		w.WriteHeader(e.status)
		return
	}
	var out []map[string]any
	for _, m := range e.meals {
		if strings.HasPrefix(strings.ToLower(m["strMeal"].(string)), r.URL.Query().Get("f")) { //nolint:forcetypeassert // test data
			out = append(out, m)
		}
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"meals": out})
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testdb.New(t)
	if err := catalog.Seed(t.Context(), pool); err != nil {
		t.Fatal(err)
	}
	store, err := settings.NewStore(pool, bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Load(t.Context()); err != nil {
		t.Fatal(err)
	}
	fs, err := blob.NewFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e := &env{pool: pool, store: store, now: time.Now()}
	srv := httptest.NewServer(http.HandlerFunc(e.serve))
	t.Cleanup(srv.Close)
	src := NewMealDB(srv.Client(), func() string { return SettingMealDBKey.Get(store) }, "Stockpot/test")
	src.origin, src.pause = srv.URL, 0
	e.Service = New(Deps{
		Pool: pool, Settings: store, Resolver: resolve.Resolver{}, Sources: []Source{src}, Media: media.New(pool, fs),
		FetchImage: func(context.Context, string) ([]byte, error) {
			e.photos++
			var b bytes.Buffer
			err := jpeg.Encode(&b, image.NewRGBA(image.Rect(0, 0, 8, 8+e.photos)), nil)
			return b.Bytes(), err
		},
		Now: func() time.Time { return e.now },
	})
	return e
}

func (e *env) set(t *testing.T, key string, v any) {
	t.Helper()
	b, _ := json.Marshal(v)
	if err := e.store.Set(t.Context(), key, b, nil); err != nil {
		t.Fatal(err)
	}
}

func (e *env) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(t.Context(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

// household makes a family with a member and stock of the given ingredients.
func (e *env) household(t *testing.T, slugs ...string) uuid.UUID {
	t.Helper()
	hh, u := uuid.New(), uuid.New()
	e.exec(t, `INSERT INTO household (id, name) VALUES ($1, 'Home')`, hh)
	e.exec(t, `INSERT INTO app_user (id, display_name, status) VALUES ($1, 'AJ', 'active')`, u)
	e.exec(t, `INSERT INTO membership (user_id, household_id, role) VALUES ($1, $2, 'owner')`, u, hh)
	for _, slug := range slugs {
		p := uuid.New()
		e.exec(t, `INSERT INTO product (id, household_id, name, ingredient_id) SELECT $1, $2, $3, id FROM ingredient WHERE slug = $3 AND household_id IS NULL`, p, hh, slug)
		e.exec(t, `INSERT INTO stock_item (id, household_id, product_id, quantity, unit) VALUES ($1, $2, $3, 1, 'ea')`, uuid.New(), hh, p)
	}
	return hh
}

func (e *env) run(t *testing.T) {
	t.Helper()
	if err := e.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func (e *env) titles(t *testing.T, hh uuid.UUID) []string {
	t.Helper()
	l, err := e.List(t.Context(), hh)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]string, 0, len(l))
	for _, p := range l {
		out = append(out, p.Title)
	}
	return out
}

func (e *env) seedMeals() {
	e.meals = []map[string]any{
		meal1("1", "Onion omelette", "Breakfast", "France", "Onion", "Eggs", "Salt"),
		meal1("2", "Beef stew", "Beef", "Irish", "Beef", "Carrots", "Potatoes"),
		meal1("3", "Apple pie", "Dessert", "British", "Onion", "Eggs"),
		meal1("4", "Pork tacos", "Pork", "Mexican", "Pork", "Avocado"),
		meal1("5", "Nothing", "Beef", "", "Beef"), // too short to be a recipe
	}
}

func TestWeeklyPicks(t *testing.T) {
	e := newEnv(t)
	e.seedMeals()
	hh := e.household(t, "onion", "egg")
	paused := e.household(t)
	e.exec(t, `UPDATE household SET disabled_at = now() WHERE id = $1`, paused)

	e.run(t) // no key: nothing is asked
	if len(e.paths) != 0 {
		t.Fatalf("asked without a key: %v", e.paths)
	}
	e.set(t, "discover.themealdb_key", "s3cret")
	e.set(t, "discover.per_week", 1)
	e.run(t)
	if len(e.paths) != 26 || e.paths[0] != "/api/json/v2/s3cret/search.php" {
		t.Fatalf("requests = %d, first %q", len(e.paths), e.paths[0])
	}
	l, err := e.List(t.Context(), hh)
	if err != nil || len(l) != 1 {
		t.Fatalf("list = %+v, %v", l, err)
	}
	p := l[0]
	// Salt is a staple: it doesn't count. The dessert fits as well but loses.
	if p.Title != "Onion omelette" || p.Have != 2 || p.Total != 2 || len(p.Missing) != 0 || p.Cover == nil {
		t.Fatalf("pick = %+v", p)
	}
	if got := e.titles(t, paused); len(got) != 0 {
		t.Fatalf("a paused family was offered %v", got)
	}
	d, err := e.Get(t.Context(), hh, p.ID)
	if err != nil || len(d.Steps) != 2 || !slices.Equal(d.Ingredients, []string{"1 Onion", "1 Eggs", "1 Salt"}) ||
		d.PageURL != "https://www.themealdb.com/meal/1" || d.OriginURL == nil {
		t.Fatalf("detail = %+v, %v", d, err)
	}

	e.now = e.now.Add(24 * time.Hour) // not due: no picks, no requests
	e.run(t)
	if len(e.titles(t, hh)) != 1 || len(e.paths) != 26 || e.photos != 4 {
		t.Fatalf("a daily run did work: %v, %d requests, %d photos", e.titles(t, hh), len(e.paths), e.photos)
	}

	if err := e.Dismiss(t.Context(), hh, p.ID); err != nil {
		t.Fatal(err)
	}
	e.exec(t, `INSERT INTO recipe (id, household_id, title) VALUES ($1, $2, 'Irish beef stew')`, uuid.New(), hh)
	e.set(t, "discover.per_week", 14)
	e.now = e.now.Add(6*24*time.Hour - time.Hour) // a week later, an hour early
	e.run(t)
	// Not the dismissed one, not a dish the family has.
	if got := e.titles(t, hh); !slices.Contains(got, "Pork tacos") || !slices.Contains(got, "Apple pie") || len(got) != 2 {
		t.Fatalf("week two = %v", got)
	}
	st, err := e.AdminStatus(t.Context())
	if err != nil || st.Offered != 3 || st.Dismissed != 1 || st.Sources[0].Recipes != 4 || st.Sources[0].Error != nil {
		t.Fatalf("status = %+v, %v", st, err)
	}
	if err := e.Dismiss(t.Context(), paused, p.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("dismissed another family's pick: %v", err)
	}
	// Anyone can read it, but it's an offer only to the family it was offered to.
	if d, err := e.Get(t.Context(), paused, p.ID); err != nil || d.PickedAt != nil || d.Cover == nil {
		t.Fatalf("another family's pick = %+v, %v", d, err)
	}
	if _, err := e.Get(t.Context(), hh, uuid.New()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown recipe: %v", err)
	}
}

func TestAll(t *testing.T) {
	e := newEnv(t)
	e.seedMeals()
	hh := e.household(t, "onion", "egg")
	e.set(t, "discover.themealdb_key", "1")
	e.set(t, "discover.per_week", 0) // no picks, but the catalogue is still kept
	e.run(t)
	all, err := e.All(t.Context(), hh)
	if err != nil || len(all) != 4 || len(e.titles(t, hh)) != 0 {
		t.Fatalf("all = %d, %v", len(all), err)
	}
	if got := all[2]; got.Title != "Onion omelette" || got.Have != 2 || got.Total != 2 || got.Cover == nil ||
		!slices.Equal(got.Ingredients, []string{"Onion", "Eggs", "Salt"}) {
		t.Fatalf("all[2] = %+v", got)
	}
	// Any family may use the photo, on a saved copy too.
	if ok, err := media.Owned(t.Context(), e.pool, hh, *all[0].Cover); err != nil || !ok {
		t.Fatalf("cover not usable: %v", err)
	}
	e.set(t, "discover.sources", "")
	if all, err := e.All(t.Context(), hh); err != nil || len(all) != 0 {
		t.Fatalf("with the source off: %d, %v", len(all), err)
	}
}

func TestPhotosStopWhenTheHostIsDown(t *testing.T) {
	e := newEnv(t)
	for _, id := range []string{"1", "2", "3", "4", "5", "6", "7"} {
		e.meals = append(e.meals, meal1(id, "Dish "+id, "Beef", "", "Beef", "Onion"))
	}
	e.set(t, "discover.themealdb_key", "1")
	works, tries := e.d.FetchImage, 0
	e.d.FetchImage = func(context.Context, string) ([]byte, error) { tries++; return nil, errors.New("down") }
	e.run(t)
	if tries != maxPhotoFails {
		t.Fatalf("tried %d photos, want %d", tries, maxPhotoFails)
	}
	e.d.FetchImage = works
	e.run(t) // the next day
	if e.photos != 7 {
		t.Fatalf("stored %d photos, want 7", e.photos)
	}
}

func TestPhotoSharedBetweenFamilies(t *testing.T) {
	e := newEnv(t)
	e.seedMeals()
	a, b := e.household(t), e.household(t)
	e.set(t, "discover.themealdb_key", "1")
	e.set(t, "discover.per_week", 14)
	e.run(t)
	if !strings.HasPrefix(e.paths[0], "/api/json/v1/1/") {
		t.Fatalf("test key asked %q", e.paths[0])
	}
	if e.photos != 4 {
		t.Fatalf("fetched %d photos, want 4", e.photos)
	}
	for _, hh := range []uuid.UUID{a, b} {
		l, err := e.List(t.Context(), hh)
		if err != nil || len(l) != 4 {
			t.Fatalf("list = %d, %v", len(l), err)
		}
		for _, p := range l {
			if p.Cover == nil {
				t.Fatalf("%s has no cover", p.Title)
			}
		}
	}
}

func TestSourceTrouble(t *testing.T) {
	e := newEnv(t)
	e.seedMeals()
	e.set(t, "discover.themealdb_key", "s3cret")

	e.status = http.StatusNotFound // an unknown key
	e.run(t)                       // no retry: it can't help
	if len(e.paths) != 2 {         // v2, then v1
		t.Fatalf("asked %v", e.paths)
	}
	st, _ := e.AdminStatus(t.Context())
	if st.Sources[0].Error == nil || !strings.Contains(*st.Sources[0].Error, "refused the API key") {
		t.Fatalf("status = %+v", st.Sources[0])
	}

	e.status = http.StatusBadGateway
	if err := e.Run(t.Context()); !errors.Is(err, ErrSource) || strings.Contains(err.Error(), "s3cret") {
		t.Fatalf("err = %v", err)
	}

	e.status = 0
	e.run(t)
	count := func() int {
		st, err := e.AdminStatus(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return st.Sources[0].Recipes
	}
	if n := count(); n != 4 {
		t.Fatalf("stored %d, want 4", n)
	}
	// A recipe taken down goes; losing most of them looks like a fault.
	e.meals = e.meals[1:]
	e.now = e.now.Add(refreshEvery)
	e.run(t)
	if n := count(); n != 3 {
		t.Fatalf("after a takedown: %d, want 3", n)
	}
	e.meals = e.meals[:1]
	e.now = e.now.Add(refreshEvery)
	e.run(t)
	if n := count(); n != 3 {
		t.Fatalf("after a faulty answer: %d, want 3", n)
	}
}

// The key is in the request path, so a network error must not repeat it.
func TestNetworkErrorHidesKey(t *testing.T) {
	m := NewMealDB(&http.Client{}, func() string { return "s3cret" }, "Stockpot/test")
	m.origin = "http://127.0.0.1:1"
	_, err := m.All(t.Context())
	if !errors.Is(err, ErrSource) || strings.Contains(err.Error(), "s3cret") {
		t.Fatalf("err = %v", err)
	}
}
