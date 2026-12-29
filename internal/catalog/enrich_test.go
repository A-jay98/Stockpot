package catalog_test

import (
	"encoding/json"
	"errors"
	"maps"
	"math"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/llm/openaicompat"
	"github.com/a-jay98/stockpot/internal/settings"
)

// fakeLLM answers enrichment requests from a name → answer table.
type fakeLLM struct {
	srv     *httptest.Server
	hits    atomic.Int32
	prompt  atomic.Value              // string: the last user message
	answers map[string]map[string]any // product name (as sent) → item fields
}

func newFakeLLM(t *testing.T, answers map[string]map[string]any) *fakeLLM {
	f := &fakeLLM{answers: answers}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.hits.Add(1)
		var body struct {
			Messages []struct{ Content string } `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		var prompt struct {
			Items []struct{ Ref, Name string } `json:"items"`
		}
		f.prompt.Store(body.Messages[len(body.Messages)-1].Content)
		_ = json.Unmarshal([]byte(body.Messages[len(body.Messages)-1].Content), &prompt)
		items := []any{}
		for _, it := range prompt.Items {
			a, ok := f.answers[it.Name]
			if !ok {
				continue // missing from the reply
			}
			full := map[string]any{
				"ref": it.Ref, "ingredient_slug": "", "extra_ingredient_slugs": []string{}, "category_slug": "", "icon": "", "brand": "",
				"new_ingredient": map[string]any{"name": "", "plural": "", "parent_slug": "", "category_slug": "", "aliases": []string{}},
				"shelf_life":     map[string]any{"fridge": 0, "freezer": 0, "pantry": 0, "opened_fridge": 0},
				"portion":        map[string]any{"qty": 0, "unit": ""}, "confidence": 0.9,
			}
			for k, v := range a {
				full[k] = v
			}
			if ni, ok := full["new_ingredient"].(map[string]any); ok {
				ni = maps.Clone(ni)
				for _, k := range []string{"scope", "language"} {
					if _, ok := ni[k]; !ok {
						ni[k] = ""
					}
				}
				full["new_ingredient"] = ni
			}
			items = append(items, full)
		}
		text, _ := json.Marshal(map[string]any{"items": items})
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{"message": map[string]any{"content": string(text)}, "finish_reason": "stop"}},
			"usage":   map[string]any{"prompt_tokens": 100, "completion_tokens": 50},
		})
	}))
	t.Cleanup(f.srv.Close)
	return f
}

type enrichEnv struct {
	*env
	en    *catalog.Enricher
	fake  *fakeLLM
	store *settings.Store
}

func newEnrichEnv(t *testing.T, answers map[string]map[string]any, reqCap int) *enrichEnv {
	t.Helper()
	e := newEnv(t)
	f := newFakeLLM(t, answers)
	store, err := settings.NewStore(e.pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Load(t.Context()); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal([]llm.ProviderConfig{{
		ID: "fake", Kind: llm.KindOpenAICompat, BaseURL: f.srv.URL, Model: "m", Enabled: true,
		ResetTZ: "UTC", JSONSchema: true, DailyRequestCap: reqCap,
	}})
	if err := store.Set(t.Context(), llm.SettingProviders.Key(), raw, nil); err != nil {
		t.Fatal(err)
	}
	router := llm.NewRouter(llm.Deps{
		Pool: e.pool, Settings: store,
		Factories: map[string]llm.Factory{llm.KindOpenAICompat: openaicompat.Factory(nil)},
	})
	if err := router.SetAPIKey(t.Context(), "fake", "k"); err != nil {
		t.Fatal(err)
	}
	return &enrichEnv{env: e, fake: f, store: store, en: catalog.NewEnricher(catalog.EnrichDeps{Pool: e.pool, Settings: store, LLM: router})}
}

func (e *enrichEnv) product(t *testing.T, name string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	if r := e.one(t, cmd("catalog.product.create", map[string]any{"id": id, "name": name})); r.Status != "applied" {
		t.Fatalf("create %s: %+v", name, r)
	}
	return id
}

type prodRow struct {
	slug, source, state string
	attempts            int
	conf                *float64
	category, icon      *string
}

func (e *enrichEnv) row(t *testing.T, id uuid.UUID) prodRow {
	t.Helper()
	var r prodRow
	err := e.pool.QueryRow(t.Context(), `SELECT coalesce(i.slug, ''), p.match_source, p.enrich_state, p.enrich_attempts, p.match_confidence, c.slug, p.icon
		FROM product p LEFT JOIN ingredient i ON i.id = p.ingredient_id LEFT JOIN category c ON c.id = p.category_id WHERE p.id = $1`, id,
	).Scan(&r.slug, &r.source, &r.state, &r.attempts, &r.conf, &r.category, &r.icon)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (e *enrichEnv) lastRun(t *testing.T) (outcome string, items, applied, failed, cached, calls int) {
	t.Helper()
	err := e.pool.QueryRow(t.Context(), `SELECT outcome, items, applied, failed, cached, calls FROM enrich_run ORDER BY started_at DESC LIMIT 1`).
		Scan(&outcome, &items, &applied, &failed, &cached, &calls)
	if err != nil {
		t.Fatal(err)
	}
	return
}

func TestEnrichBatchSuccessInvalidAndIdempotent(t *testing.T) {
	e := newEnrichEnv(t, map[string]map[string]any{
		"Zorbo fruit": {
			"ingredient_slug": "avocado", "category_slug": "produce-fruit", "icon": "avocado", "brand": "Zorbo", "confidence": 0.7,
			"shelf_life": map[string]any{"fridge": 4, "freezer": 0, "pantry": 0, "opened_fridge": 0},
		},
		"Kumquats":     {"new_ingredient": map[string]any{"name": "Kumquat", "plural": "Kumquats", "parent_slug": "citrus", "category_slug": "", "aliases": []string{"cumquat"}}},
		"Weird thing":  {"ingredient_slug": "no-such-ingredient"},
		"Bad icon":     {"ingredient_slug": "milk", "icon": "not-an-icon"},
		"Both set":     {"ingredient_slug": "milk", "new_ingredient": map[string]any{"name": "Cream", "plural": "", "parent_slug": "milk", "category_slug": "", "aliases": []string{}}},
		"Also missing": nil, // the model leaves it out
	}, 100)
	ctx := t.Context()
	zorbo := e.product(t, "Zorbo fruit")
	kum := e.product(t, "Kumquats")
	weird := e.product(t, "Weird thing")
	badIcon := e.product(t, "Bad icon")
	both := e.product(t, "Both set")
	missing := e.product(t, "Also missing")
	delete(e.fake.answers, "Also missing")
	// A product the user matched is never picked up.
	user := e.product(t, "Mystery bar")
	var milk uuid.UUID
	_ = e.pool.QueryRow(ctx, `SELECT id FROM ingredient WHERE slug = 'milk'`).Scan(&milk)
	e.one(t, cmd("catalog.product.set_ingredient", map[string]any{"id": user, "ingredientId": milk}))

	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	if got := e.row(t, zorbo); got.slug != "avocado" || got.source != "llm" || got.state != "done" || got.conf == nil || math.Abs(*got.conf-0.7) > 1e-6 || got.category == nil || *got.category != "produce-fruit" || got.icon == nil || *got.icon != "avocado" {
		t.Fatalf("zorbo = %+v", got)
	}
	var brand *string
	var shelf []byte
	_ = e.pool.QueryRow(ctx, `SELECT brand, shelf_life FROM product WHERE id = $1`, zorbo).Scan(&brand, &shelf)
	if brand == nil || *brand != "Zorbo" || string(shelf) != `{"fridge": 4}` {
		t.Fatalf("brand %v shelf %s", brand, shelf)
	}
	k := e.row(t, kum)
	if k.slug != "kumquat" || k.source != "llm" || k.state != "done" {
		t.Fatalf("kumquat = %+v", k)
	}
	var src, parent string
	var hh *uuid.UUID
	if err := e.pool.QueryRow(ctx, `SELECT i.source, p.slug, i.household_id FROM ingredient i JOIN ingredient p ON p.id = i.parent_id WHERE i.slug = 'kumquat'`).Scan(&src, &parent, &hh); err != nil ||
		src != "llm" || parent != "citrus" || hh == nil || *hh != e.hh {
		t.Fatalf("new ingredient: %s %s %v %v", src, parent, hh, err)
	}
	for name, id := range map[string]uuid.UUID{"weird": weird, "bad icon": badIcon, "both": both, "missing": missing} {
		if r := e.row(t, id); r.state != "pending" || r.attempts != 1 || r.source == "llm" {
			t.Errorf("%s = %+v, want pending with one attempt", name, r)
		}
	}
	if r := e.row(t, user); r.source != "user" || r.slug != "milk" {
		t.Fatalf("user pick changed: %+v", r)
	}
	if outcome, items, applied, failed, _, calls := e.lastRun(t); outcome != "partial" || items != 6 || applied != 2 || failed != 4 || calls != 1 {
		t.Fatalf("run = %s items %d applied %d failed %d calls %d", outcome, items, applied, failed, calls)
	}
	var audits int
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM audit_event WHERE action = 'catalog.enrich.apply' AND after->>'actor' = 'system:enricher' AND household_id = $1`, e.hh).Scan(&audits)
	if audits != 2 {
		t.Fatalf("audit events = %d", audits)
	}

	// Rerun: the invalid ones are tried again (attempts 2, then 3 = failed); the
	// applied ones are not touched and cost nothing.
	hits := e.fake.hits.Load()
	for range 2 {
		if err := e.en.Run(ctx, catalog.TriggerScheduled, nil); err != nil {
			t.Fatal(err)
		}
	}
	if r := e.row(t, weird); r.state != "failed" || r.attempts != 3 {
		t.Fatalf("weird after 3 attempts = %+v", r)
	}
	if e.fake.hits.Load() != hits+2 {
		t.Fatalf("hits %d, want %d", e.fake.hits.Load(), hits+2)
	}
	if err := e.en.Run(ctx, catalog.TriggerScheduled, nil); err != nil { // nothing left: no call, no run row
		t.Fatal(err)
	}
	var runs int
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM enrich_run`).Scan(&runs)
	if e.fake.hits.Load() != hits+2 || runs != 3 {
		t.Fatalf("idle rerun called the LLM or recorded a run: hits %d runs %d", e.fake.hits.Load(), runs)
	}
	if r := e.row(t, zorbo); r.slug != "avocado" || math.Abs(*r.conf-0.7) > 1e-6 {
		t.Fatalf("zorbo changed on rerun: %+v", r)
	}

	// Retry failed puts them back.
	n, err := e.en.RetryFailed(ctx)
	if err != nil || n != 4 {
		t.Fatalf("RetryFailed = %d, %v", n, err)
	}
}

func TestEnrichCachesAcrossHouseholds(t *testing.T) {
	e := newEnrichEnv(t, map[string]map[string]any{"Kumquats": {"ingredient_slug": "orange"}}, 100)
	ctx := t.Context()
	a := e.product(t, "Kumquats")
	if err := e.en.Run(ctx, catalog.TriggerScheduled, nil); err != nil {
		t.Fatal(err)
	}
	hits := e.fake.hits.Load()

	// Another household adds the same name: answered from the cache.
	other := e.household(t, "Other")
	b := uuid.New()
	if _, err := e.pool.Exec(ctx, `INSERT INTO product (id, household_id, name) VALUES ($1, $2, 'kumquats')`, b, other); err != nil {
		t.Fatal(err)
	}
	if err := e.en.Run(ctx, catalog.TriggerScheduled, nil); err != nil {
		t.Fatal(err)
	}
	if e.fake.hits.Load() != hits {
		t.Fatal("cached name called the LLM again")
	}
	if r := e.row(t, b); r.slug != "orange" || r.source != "llm" || r.state != "done" {
		t.Fatalf("other household's product = %+v", r)
	}
	if _, _, applied, _, cached, calls := e.lastRun(t); applied != 0 || cached != 1 || calls != 0 {
		t.Fatalf("run applied %d cached %d calls %d", applied, cached, calls)
	}
	_ = a
}

func TestEnrichDeferredWithoutHeadroom(t *testing.T) {
	e := newEnrichEnv(t, map[string]map[string]any{"Kumquats": {"ingredient_slug": "orange"}}, 10)
	ctx := t.Context()
	p := e.product(t, "Kumquats")
	// 6 of 10 requests used by interactive features: exactly the 40% reserve is left.
	for range 6 {
		if _, err := e.pool.Exec(ctx, `INSERT INTO llm_call (time, feature, provider, model, tokens_in, tokens_out, latency_ms, status, cache_hit)
			VALUES (now(), 'x', 'fake', 'm', 1, 1, 1, 'ok', false)`); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.en.Run(ctx, catalog.TriggerScheduled, nil); err != nil {
		t.Fatal(err)
	}
	if e.fake.hits.Load() != 0 {
		t.Fatal("background run called the LLM under the reserve")
	}
	var outcome string
	var reason *string
	_ = e.pool.QueryRow(ctx, `SELECT outcome, reason FROM enrich_run`).Scan(&outcome, &reason)
	if outcome != "deferred" || reason == nil {
		t.Fatalf("outcome %s reason %v", outcome, reason)
	}
	if r := e.row(t, p); r.state != "pending" || r.attempts != 0 {
		t.Fatalf("deferral used an attempt: %+v", r)
	}
	// Flag off: scheduled runs do nothing at all.
	if err := settings.SetValue(ctx, e.store, catalog.FlagEnrich, false, nil); err != nil {
		t.Fatal(err)
	}
	if err := e.en.Run(ctx, catalog.TriggerScheduled, nil); err != nil {
		t.Fatal(err)
	}
	var runs int
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM enrich_run`).Scan(&runs)
	if runs != 1 {
		t.Fatalf("runs = %d", runs)
	}
}

func TestAdminIngredientOps(t *testing.T) {
	e := newEnrichEnv(t, map[string]map[string]any{
		"Kumquats": {"new_ingredient": map[string]any{"name": "Kumquat", "plural": "Kumquats", "parent_slug": "citrus", "category_slug": "", "aliases": []string{}}},
	}, 100)
	ctx := t.Context()
	p := e.product(t, "Kumquats")
	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	var kum, orange uuid.UUID
	_ = e.pool.QueryRow(ctx, `SELECT id FROM ingredient WHERE slug = 'kumquat'`).Scan(&kum)
	_ = e.pool.QueryRow(ctx, `SELECT id FROM ingredient WHERE slug = 'orange'`).Scan(&orange)
	st, err := e.en.Status(ctx)
	if err != nil || len(st.LLMIngredients) != 1 || st.LLMIngredients[0].Products != 1 || st.Counts["done"] != 1 {
		t.Fatalf("status = %+v, %v", st, err)
	}
	// Global ingredients can't be touched here.
	if err := e.en.DeleteIngredient(ctx, orange); !errors.Is(err, catalog.ErrNotReviewable) {
		t.Fatalf("delete global: %v", err)
	}
	if err := e.en.Promote(ctx, kum); err != nil {
		t.Fatal(err)
	}
	var hh *uuid.UUID
	var src string
	_ = e.pool.QueryRow(ctx, `SELECT household_id, source FROM ingredient WHERE id = $1`, kum).Scan(&hh, &src)
	if hh != nil || src != "admin" {
		t.Fatalf("promoted: %v %s", hh, src)
	}
	// It is no longer an enricher ingredient: merge now refuses.
	if err := e.en.Merge(ctx, kum, "orange"); !errors.Is(err, catalog.ErrNotReviewable) {
		t.Fatalf("merge promoted: %v", err)
	}

	// A second one, merged away: products move, the name becomes an alias.
	e2 := e.product(t, "Jabuticabas")
	e.fake.answers["Jabuticabas"] = map[string]any{"new_ingredient": map[string]any{"name": "Jabuticaba", "plural": "Jabuticabas", "parent_slug": "citrus", "category_slug": "", "aliases": []string{}}}
	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	var pom uuid.UUID
	_ = e.pool.QueryRow(ctx, `SELECT id FROM ingredient WHERE slug = 'jabuticaba'`).Scan(&pom)
	if err := e.en.Merge(ctx, pom, "kumquat"); err != nil {
		t.Fatal(err)
	}
	if r := e.row(t, e2); r.slug != "kumquat" {
		t.Fatalf("product after merge = %+v", r)
	}
	var alias bool
	_ = e.pool.QueryRow(ctx, `SELECT 'jabuticaba' = ANY(aliases) FROM ingredient WHERE id = $1`, kum).Scan(&alias)
	if alias {
		t.Fatal("a household's name became an alias of a global ingredient")
	}
	_ = p
}

func TestMatchSemantics(t *testing.T) {
	e := newEnv(t)
	ctx := e.ctx
	cl := uuid.New()
	e.one(t, cmd("catalog.product.create", map[string]any{"id": cl, "name": "Cuties clementines"}))
	ap := uuid.New()
	e.one(t, cmd("catalog.product.create", map[string]any{"id": ap, "name": "Apples"}))
	for _, pid := range []uuid.UUID{cl, ap} {
		if _, err := e.pool.Exec(ctx, `INSERT INTO stock_item (id, household_id, product_id, quantity) VALUES (gen_random_uuid(), $1, $2, 3)`, e.hh, pid); err != nil {
			t.Fatal(err)
		}
	}
	// A recipe asking for mandarin matches the clementines in stock (a kind of
	// mandarin), not the apples.
	res, err := catalog.MatchText(ctx, e.pool, resolve0{}, e.hh, "good mandarins")
	if err != nil || res.Ingredient == nil || res.Ingredient.Slug != "mandarin" || len(res.Products) != 1 || res.Products[0].ID != cl {
		t.Fatalf("mandarin: %+v, %v", res, err)
	}
	// The other way round does not hold: asking for clementine finds no mandarin product.
	if res, _ = catalog.MatchText(ctx, e.pool, resolve0{}, e.hh, "clementines"); len(res.Products) != 1 {
		t.Fatalf("clementine: %+v", res)
	}
	// Out of stock products do not match.
	if _, err := e.pool.Exec(ctx, `UPDATE stock_item SET deleted_at = now() WHERE product_id = $1`, cl); err != nil {
		t.Fatal(err)
	}
	if res, _ = catalog.MatchText(ctx, e.pool, resolve0{}, e.hh, "mandarin"); len(res.Products) != 0 {
		t.Fatalf("out of stock matched: %+v", res)
	}
	if res, err = catalog.MatchText(ctx, e.pool, resolve0{}, e.hh, "zzqx"); err != nil || res.Ingredient != nil || res.Products == nil {
		t.Fatalf("unknown: %+v %v", res, err)
	}
}

type resolve0 = resolve.Resolver

func TestDeleteAndMergeClearTheEnrichCache(t *testing.T) {
	kumquat := map[string]any{"new_ingredient": map[string]any{"name": "Kumquat", "plural": "Kumquats", "parent_slug": "citrus", "category_slug": "", "aliases": []string{}}}
	e := newEnrichEnv(t, map[string]map[string]any{"Kumquats": kumquat, "Calamansi": kumquat}, 100)
	ctx := t.Context()
	a := e.product(t, "Kumquats")
	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	var kum uuid.UUID
	_ = e.pool.QueryRow(ctx, `SELECT id FROM ingredient WHERE slug = 'kumquat'`).Scan(&kum)

	// Delete: the cached answer that created it goes too, so the next run
	// asks again (here the model now picks an existing ingredient) instead of
	// resurrecting a "kumquat-2".
	if err := e.en.DeleteIngredient(ctx, kum); err != nil {
		t.Fatal(err)
	}
	var cached int
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM enrich_cache`).Scan(&cached)
	if cached != 0 {
		t.Fatalf("cache rows after delete = %d", cached)
	}
	e.fake.answers["Kumquats"] = map[string]any{"ingredient_slug": "orange"}
	hits := e.fake.hits.Load()
	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	var recreated int
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM ingredient WHERE slug LIKE 'kumquat%' AND deleted_at IS NULL`).Scan(&recreated)
	if recreated != 0 || e.fake.hits.Load() != hits+1 {
		t.Fatalf("recreated %d, hits %d (want %d)", recreated, e.fake.hits.Load(), hits+1)
	}
	if r := e.row(t, a); r.slug != "orange" {
		t.Fatalf("product = %+v", r)
	}

	// Merge: cached answers naming the merged ingredient now name the target.
	b := e.product(t, "Calamansi")
	e.fake.answers["Calamansi"] = kumquat
	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	var cal uuid.UUID
	_ = e.pool.QueryRow(ctx, `SELECT id FROM ingredient WHERE slug LIKE 'kumquat%' AND deleted_at IS NULL`).Scan(&cal)
	if err := e.en.Merge(ctx, cal, "lemon"); err != nil {
		t.Fatal(err)
	}
	var n int
	_ = e.pool.QueryRow(ctx, `SELECT count(*) FROM enrich_cache WHERE result->>'ingredient_slug' = 'lemon' AND result->'new_ingredient'->>'name' = ''`).Scan(&n)
	if n != 1 {
		t.Fatalf("cached answers pointing at the merge target = %d", n)
	}
	_ = b
}

func TestCandidatesAreGlobalOnly(t *testing.T) {
	e := newEnv(t)
	if _, err := e.pool.Exec(t.Context(), `INSERT INTO ingredient (household_id, slug, name, source) VALUES ($1, 'secret-sauce', 'Secret sauce', 'household')`, e.hh); err != nil {
		t.Fatal(err)
	}
	cs, err := resolve.Candidates(t.Context(), e.pool, e.hh, "secret sauce", nil, 8)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range cs {
		if c.Slug == "secret-sauce" {
			t.Fatal("household ingredient offered to the LLM")
		}
	}
}

func TestEnrichSetsDefaultPortion(t *testing.T) {
	e := newEnrichEnv(t, map[string]map[string]any{
		"Zibble drink":  {"ingredient_slug": "milk", "portion": map[string]any{"qty": 2, "unit": "l"}},
		"Zibble picked": {"ingredient_slug": "milk", "portion": map[string]any{"qty": 2, "unit": "l"}},
		"Zibble odd":    {"ingredient_slug": "milk", "portion": map[string]any{"qty": 3, "unit": "barrel"}},
	}, 100)
	ctx := t.Context()
	oat := e.product(t, "Zibble drink")
	picked := e.product(t, "Zibble picked")
	odd := e.product(t, "Zibble odd")
	// The person chose an amount for this one: it stays.
	if _, err := e.pool.Exec(ctx, `UPDATE product SET default_qty = 1, default_unit = 'carton' WHERE id = $1`, picked); err != nil {
		t.Fatal(err)
	}
	var list uuid.UUID
	if err := e.pool.QueryRow(ctx, `SELECT id FROM shopping_list WHERE household_id = $1 LIMIT 1`, e.hh).Scan(&list); err != nil {
		t.Fatal(err)
	}
	item := func(product uuid.UUID, qty, unit *string) uuid.UUID {
		id := uuid.New()
		if _, err := e.pool.Exec(ctx, `INSERT INTO shopping_item (id, household_id, list_id, product_id, qty, unit)
			VALUES ($1, $2, $3, $4, $5::numeric, $6)`, id, e.hh, list, product, qty, unit); err != nil {
			t.Fatal(err)
		}
		return id
	}
	str := func(s string) *string { return &s }
	auto := item(oat, str("1"), str("carton"))  // the automatic "one of them"
	typed := item(oat, str("3"), str("carton")) // a number the person typed
	bare := item(oat, nil, nil)
	keep := item(picked, nil, nil)

	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	amount := func(table string, id uuid.UUID) string {
		var q, u *string
		if err := e.pool.QueryRow(ctx, `SELECT `+map[string]string{"product": "default_qty::text, default_unit", "shopping_item": "qty::text, unit"}[table]+
			` FROM `+table+` WHERE id = $1`, id).Scan(&q, &u); err != nil {
			t.Fatal(err)
		}
		if q == nil {
			q = str("")
		}
		if u == nil {
			u = str("")
		}
		return *q + " " + *u
	}
	for name, c := range map[string]struct {
		table string
		id    uuid.UUID
		want  string
	}{
		"oat default":    {"product", oat, "2 l"},
		"picked default": {"product", picked, "1 carton"},
		"odd default":    {"product", odd, " "},
		"auto item":      {"shopping_item", auto, "2 l"},
		"typed item":     {"shopping_item", typed, "3 carton"},
		"bare item":      {"shopping_item", bare, "2 l"},
		"picked item":    {"shopping_item", keep, "1 carton"},
	} {
		if got := amount(c.table, c.id); got != c.want {
			t.Errorf("%s = %q, want %q", name, got, c.want)
		}
	}
	if r := e.row(t, odd); r.state != "done" {
		t.Fatalf("an unusable portion failed the answer: %+v", r)
	}
}

// Regression: "Pigs in a blanket" got only look-alike spellings (pie, pita,
// onion) to choose from, and nothing said which parents exist.
func TestEnrichPreparedDish(t *testing.T) {
	ni := func(parent string) map[string]any {
		return map[string]any{"new_ingredient": map[string]any{
			"name": "Pigs in a blanket", "plural": "Pigs in a blanket", "parent_slug": parent, "category_slug": "", "aliases": []string{},
		}}
	}
	top := ni("")
	top["new_ingredient"].(map[string]any)["name"] = "Zorbo bites"
	bad := ni("no-such-parent")
	bad["new_ingredient"].(map[string]any)["name"] = "Zxqv plugh"
	e := newEnrichEnv(t, map[string]map[string]any{"Pigs in a blanket": ni("frozen-meals"), "Zorbo bites": top, "Zxqv plugh": bad}, 100)
	ctx := t.Context()
	pigs, bites, unknown := e.product(t, "Pigs in a blanket"), e.product(t, "Zorbo bites"), e.product(t, "Zxqv plugh")
	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	var prompt struct {
		All []string `json:"all_ingredient_slugs"`
	}
	if err := json.Unmarshal([]byte(e.fake.prompt.Load().(string)), &prompt); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"frozen-meals", "sausage"} {
		if !slices.Contains(prompt.All, want) {
			t.Errorf("the prompt does not offer %s", want)
		}
	}
	if r := e.row(t, pigs); r.slug != "pigs-in-a-blanket" || r.state != "done" {
		t.Errorf("pigs = %+v", r)
	}
	// No broader kind is fine; an invented one is not.
	if r := e.row(t, bites); r.slug != "zorbo-bites" || r.state != "done" {
		t.Errorf("bites = %+v", r)
	}
	if r := e.row(t, unknown); r.state != "pending" || r.attempts != 1 {
		t.Errorf("invented parent = %+v", r)
	}
}

// Clearing a match queues the product again, with all its tries: a leftover
// count would keep it pending forever.
func TestClearedMatchIsTriedAgain(t *testing.T) {
	e := newEnrichEnv(t, map[string]map[string]any{"Kumquats": {"ingredient_slug": "orange"}}, 100)
	ctx := t.Context()
	p := e.product(t, "Kumquats")
	if _, err := e.pool.Exec(ctx, `UPDATE product SET enrich_attempts = 3, enrich_state = 'failed' WHERE id = $1`, p); err != nil {
		t.Fatal(err)
	}
	if r := e.one(t, cmd("catalog.product.update", map[string]any{"id": p, "ingredientId": nil})); r.Status != "applied" {
		t.Fatalf("update: %+v", r)
	}
	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	if r := e.row(t, p); r.slug != "orange" || r.state != "done" {
		t.Fatalf("product = %+v", r)
	}
}

// An ingredient the LLM adds works at once for the family that typed it and
// reaches nobody else until an admin approves it.
func TestEnrichAddsForOneFamilyUntilApproved(t *testing.T) {
	e := newEnrichEnv(t, map[string]map[string]any{
		"Saucisses en croûte": {"new_ingredient": map[string]any{
			"name": "Pigs in a blanket", "plural": "", "parent_slug": "frozen-meals", "category_slug": "",
			"aliases": []string{"saucisses en croûte"}, "scope": "general", "language": "fr",
		}},
		"Zorbo bites": {"new_ingredient": map[string]any{
			"name": "Zorbo bites", "plural": "", "parent_slug": "", "category_slug": "", "aliases": []string{}, "scope": "huge", "language": "Martian",
		}},
	}, 100)
	ctx := t.Context()
	p := e.product(t, "Saucisses en croûte")
	e.product(t, "Zorbo bites")
	if err := e.en.Run(ctx, catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	if r := e.row(t, p); r.slug != "pigs-in-a-blanket" || r.state != "done" {
		t.Fatalf("product = %+v", r)
	}
	other := e.household(t, "Other")
	resolves := func(hh uuid.UUID) bool {
		m, err := resolve.Resolver{}.Resolve(ctx, e.pool, hh, "pigs in a blanket", nil)
		if err != nil {
			t.Fatal(err)
		}
		return m != nil && m.Slug == "pigs-in-a-blanket"
	}
	if !resolves(e.hh) || resolves(other) {
		t.Fatalf("before approval: own %v, other %v; want own only", resolves(e.hh), resolves(other))
	}
	st, err := e.en.Status(ctx)
	if err != nil || len(st.LLMIngredients) != 2 {
		t.Fatalf("review list = %+v, %v", st.LLMIngredients, err)
	}
	for _, i := range st.LLMIngredients {
		switch i.Slug {
		case "pigs-in-a-blanket":
			if i.Typed == nil || *i.Typed != "Saucisses en croûte" || i.Scope == nil || *i.Scope != "general" || i.Lang == nil || *i.Lang != "fr" {
				t.Errorf("review = %+v", i)
			}
			if err := e.en.Promote(ctx, i.ID); err != nil {
				t.Fatal(err)
			}
		case "zorbo-bites": // odd labels are dropped, not held against it
			if i.Scope != nil || i.Lang != nil {
				t.Errorf("review = %+v", i)
			}
		}
	}
	if !resolves(other) {
		t.Fatal("approved ingredient does not reach the other family")
	}
}

func TestEnrichLogsWhyAnAnswerWasNotUsed(t *testing.T) {
	e := newEnrichEnv(t, map[string]map[string]any{
		"Pigs in a blanket": {"new_ingredient": map[string]any{"name": "Pigs in a blanket", "plural": "", "parent_slug": "no-such-thing", "category_slug": "", "aliases": []string{}}},
	}, 0)
	pigs := e.product(t, "Pigs in a blanket")
	if e.row(t, pigs).state != "pending" {
		t.Fatal("the rules matched it")
	}
	if err := e.en.Run(t.Context(), catalog.TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	var ask, notes string
	var problem bool
	if err := e.pool.QueryRow(t.Context(), `SELECT ask, notes::text, problem FROM llm_log ORDER BY id LIMIT 1`).Scan(&ask, &notes, &problem); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(ask, "Pigs in a blanket") || !strings.Contains(notes, "Pigs in a blanket: not used") || !problem {
		t.Fatalf("ask %q, notes %s, problem %v", ask, notes, problem)
	}
}
