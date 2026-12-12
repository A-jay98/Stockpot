package storelogo

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

// logoPNG is a w×h transparent PNG with a red block at (x, y, x+bw, y+bh).
func logoPNG(t *testing.T, w, h, x, y, bw, bh int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for yy := y; yy < y+bh; yy++ {
		for xx := x; xx < x+bw; xx++ {
			img.Set(xx, yy, color.NRGBA{R: 200, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestPrepareCropsToInk(t *testing.T) {
	p, err := prepare(logoPNG(t, 400, 300, 100, 100, 200, 50))
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(p.PNG))
	if err != nil {
		t.Fatal(err)
	}
	b := img.Bounds()
	if b.Dx() > 215 || b.Dx() < 200 || b.Dy() > 60 || b.Dy() < 50 {
		t.Fatalf("cropped to %v, want about 200×50", b)
	}
	if p.Aspect < 3.5 || p.Aspect > 4.5 {
		t.Fatalf("aspect %.2f, want about 4", p.Aspect)
	}
	// Transparent corners become white.
	if r, g, bl, _ := img.At(0, 0).RGBA(); r>>8 < 0xF0 || g>>8 < 0xF0 || bl>>8 < 0xF0 {
		if r>>8 != 200 { // the pad may be ink-free or the block itself
			t.Fatalf("corner = %v", img.At(0, 0))
		}
	}
	if _, err := prepare(logoPNG(t, 100, 100, 0, 0, 0, 0)); !errors.Is(err, errBadLogo) {
		t.Fatalf("blank: %v", err)
	}
	if _, err := prepare(logoPNG(t, 600, 100, 0, 50, 600, 2)); !errors.Is(err, errBadLogo) {
		t.Fatalf("a thin line: %v", err)
	}
	if _, err := prepare([]byte("not an image")); !errors.Is(err, errBadLogo) {
		t.Fatalf("garbage: %v", err)
	}
}

func TestSiteIconsBestFirst(t *testing.T) {
	base, _ := url.Parse("https://shop.example/en/")
	page := `<html><head>
		<link rel="icon" href="/favicon.ico">
		<link rel="icon" type="image/png" sizes="32x32" href="/i32.png">
		<link rel="icon" type="image/png" sizes="192x192" href="i192.png">
		<link rel="mask-icon" href="/mask.png">
		<link rel="icon" href="/logo.svg">
		<link rel="apple-touch-icon" href="https://cdn.example/touch.png">
		<link rel="stylesheet" href="/x.css">
	</head></html>`
	got := siteIcons([]byte(page), base)
	want := []string{"https://cdn.example/touch.png", "https://shop.example/en/i192.png", "https://shop.example/i32.png"}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("siteIcons = %v, want %v", got, want)
	}
}

func TestLogoFileAndDomain(t *testing.T) {
	entity := `{"entities":{"Q1":{"claims":{"P154":[
		{"rank":"deprecated","mainsnak":{"datavalue":{"value":"Old.png"}}},
		{"rank":"normal","mainsnak":{"datavalue":{"value":"Normal.svg"}}},
		{"rank":"preferred","mainsnak":{"datavalue":{"value":"Best.svg"}}}]}}}}`
	if f := logoFile([]byte(entity), "Q1"); f != "Best.svg" {
		t.Fatalf("logoFile = %q", f)
	}
	for in, want := range map[string]string{
		"https://www.Farmboy.ca/": "www.farmboy.ca", "farmboy.ca": "farmboy.ca", "farmboy.ca/en": "farmboy.ca",
		"": "", "localhost": "", "not a host": "", "a.b/../../etc": "a.b",
	} {
		if got := cleanDomain(in); got != want {
			t.Errorf("cleanDomain(%q) = %q, want %q", in, got, want)
		}
	}
}

// fakeWeb serves Wikipedia, Wikidata, Commons and one shop's site from maps.
type fakeWeb struct {
	json   map[string]string
	pages  map[string]string
	images map[string][]byte
	asked  []string
}

func (f *fakeWeb) FetchJSON(_ context.Context, raw string) ([]byte, error) {
	f.asked = append(f.asked, raw)
	for k, v := range f.json {
		if strings.Contains(raw, k) {
			return []byte(v), nil
		}
	}
	return nil, errors.New("404")
}

func (f *fakeWeb) FetchPage(_ context.Context, raw string) ([]byte, *url.URL, error) {
	f.asked = append(f.asked, raw)
	if p, ok := f.pages[raw]; ok {
		u, _ := url.Parse(raw)
		return []byte(p), u, nil
	}
	return nil, nil, errors.New("404")
}

func (f *fakeWeb) FetchImage(_ context.Context, raw string) ([]byte, error) {
	f.asked = append(f.asked, raw)
	if b, ok := f.images[raw]; ok {
		return b, nil
	}
	return nil, errors.New("404")
}

type fakeLLM struct {
	answers map[string]Guess
	err     error
	calls   int
}

func (f *fakeLLM) Complete(_ context.Context, req llm.Request) (llm.Response, error) {
	f.calls++
	if f.err != nil {
		return llm.Response{}, f.err
	}
	var in struct{ Store, Region string }
	_ = json.Unmarshal([]byte(req.Messages[len(req.Messages)-1].Text), &in)
	g, ok := f.answers[in.Store]
	if !ok {
		g = Guess{}
	}
	raw, _ := json.Marshal(g)
	return llm.Response{JSON: raw}, nil
}

func web(t *testing.T) *fakeWeb {
	logo := logoPNG(t, 300, 100, 10, 10, 280, 80)
	return &fakeWeb{
		json: map[string]string{
			"titles=Farm+Boy":          `{"query":{"pages":{"1":{"title":"Farm Boy","description":"Canadian grocery chain","pageprops":{"wikibase_item":"Q5435469"}}}}}`,
			"titles=Gus%27s+Groceries": `{"query":{"pages":{"2":{"title":"Gus's Groceries","description":"Canadian supermarket","pageprops":{"wikibase_item":"Q2"}}}}}`,
			"titles=Bakery":            `{"query":{"pages":{"3":{"title":"Bakery","description":"Establishment that produces baked goods","pageprops":{"wikibase_item":"Q3"}}}}}`,
			"EntityData/Q5435469.json": `{"entities":{"Q5435469":{"claims":{"P154":[{"rank":"normal","mainsnak":{"datavalue":{"value":"Farm Boy logo.svg"}}}]}}}}`,
			"EntityData/Q2.json":       `{"entities":{"Q2":{"claims":{"P154":[{"rank":"normal","mainsnak":{"datavalue":{"value":"Gus.png"}}}]}}}}`,
			"EntityData/Q3.json":       `{"entities":{"Q3":{"claims":{"P154":[{"rank":"normal","mainsnak":{"datavalue":{"value":"Bread.png"}}}]}}}}`,
		},
		pages: map[string]string{
			"https://www.cornerfresh.ca/": `<link rel="apple-touch-icon" href="/touch.png">`,
		},
		images: map[string][]byte{
			"https://commons.wikimedia.org/wiki/Special:FilePath/Farm%20Boy%20logo.svg?width=512": logo,
			"https://commons.wikimedia.org/wiki/Special:FilePath/Gus.png?width=512":               logo,
			"https://commons.wikimedia.org/wiki/Special:FilePath/Bread.png?width=512":             logo,
			"https://www.cornerfresh.ca/touch.png":                                                logo,
		},
	}
}

func TestFind(t *testing.T) {
	w := web(t)
	ai := &fakeLLM{answers: map[string]Guess{
		"farm boy":     {Known: true, Name: "Farm Boy", Wikipedia: "Farm Boy", Domain: "www.farmboy.ca"},
		"Corner Fresh": {Known: true, Name: "Corner Fresh", Domain: "https://www.cornerfresh.ca/"},
	}}
	f := &Finder{Fetch: w, LLM: ai}
	got, err := f.Find(t.Context(), "farm boy", "America/Toronto")
	if err != nil || got.Source != "Wikipedia: Farm Boy" || len(got.Image) == 0 {
		t.Fatalf("Find(farm boy) = %q, %v", got.Source, err)
	}
	got, err = f.Find(t.Context(), "Corner Fresh", "America/Toronto")
	if err != nil || got.Source != "www.cornerfresh.ca" {
		t.Fatalf("Find(Corner Fresh) = %q, %v", got.Source, err)
	}
	if _, err := f.Find(t.Context(), "Mom's kitchen", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown store: %v", err)
	}

	// Without the LLM: the same-named article, only when it is about a shop.
	f.LLM = &fakeLLM{err: llm.ErrUnavailable}
	if got, err := f.Find(t.Context(), "Gus's Groceries", ""); err != nil || got.Source != "Wikipedia: Gus's Groceries" {
		t.Fatalf("no LLM, shop article = %q, %v", got.Source, err)
	}
	if _, err := f.Find(t.Context(), "Bakery", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("no LLM, not a shop: %v", err)
	}
	// Quota is low: wait, don't guess.
	f.LLM = &fakeLLM{err: llm.ErrDeferred}
	if _, err := f.Find(t.Context(), "Gus's Groceries", ""); !errors.Is(err, llm.ErrDeferred) {
		t.Fatalf("deferred: %v", err)
	}
}

func TestRun(t *testing.T) {
	ctx := t.Context()
	pool := testdb.New(t)
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Load(ctx); err != nil {
		t.Fatal(err)
	}
	var hh uuid.UUID
	if err := pool.QueryRow(ctx, `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Home') RETURNING id`).Scan(&hh); err != nil {
		t.Fatal(err)
	}
	ids := map[string]uuid.UUID{}
	for i, name := range []string{"farm boy", "Mom's kitchen", "Costco Burnaby", "Corner Fresh"} {
		ids[name] = uuid.New()
		if _, err := pool.Exec(ctx, `INSERT INTO store (id, household_id, name, sort, region) VALUES ($1, $2, $3, $4, 'America/Toronto')`,
			ids[name], hh, name, i); err != nil {
			t.Fatal(err)
		}
	}
	ai := &fakeLLM{answers: map[string]Guess{
		"farm boy": {Known: true, Name: "Farm Boy", Wikipedia: "Farm Boy"},
	}}
	var uploads int
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	svc := New(Deps{
		Pool: pool, Settings: store, Finder: &Finder{Fetch: web(t), LLM: ai},
		Upload: func(_ context.Context, got uuid.UUID, ct string, data []byte) (string, error) {
			if got != hh || ct != "image/png" || len(data) == 0 {
				t.Errorf("upload %v %s %d", got, ct, len(data))
			}
			uploads++
			return "sha256-logo", nil
		},
		HasBuiltInLogo: func(name string) bool { return strings.HasPrefix(name, "Costco") },
		Now:            func() time.Time { return now },
	})
	// Corner Fresh's lookup fails (the LLM doesn't know it, fake web 404s): none.
	n, err := svc.Run(ctx)
	if err != nil || n != 1 || uploads != 1 {
		t.Fatalf("Run = %d, %v (uploads %d)", n, err, uploads)
	}
	state := func(name string) (s, blob, source string) {
		t.Helper()
		var sp, bp, srcp *string
		if err := pool.QueryRow(ctx, `SELECT logo_state, logo_blob, logo_source FROM store WHERE id = $1`, ids[name]).Scan(&sp, &bp, &srcp); err != nil {
			t.Fatal(err)
		}
		deref := func(p *string) string {
			if p == nil {
				return ""
			}
			return *p
		}
		return deref(sp), deref(bp), deref(srcp)
	}
	if s, b, src := state("farm boy"); s != "pending" || b != "sha256-logo" || src != "Wikipedia: Farm Boy" {
		t.Fatalf("farm boy = %s %s %s", s, b, src)
	}
	if s, _, src := state("Costco Burnaby"); s != "none" || src != "built-in" {
		t.Fatalf("costco = %s %s", s, src)
	}
	if s, _, _ := state("Mom's kitchen"); s != "none" {
		t.Fatalf("mom's = %s", s)
	}
	// Nothing left to do: a second run asks nobody.
	calls := ai.calls
	if n, err := svc.Run(ctx); err != nil || n != 0 || ai.calls != calls {
		t.Fatalf("second run = %d, %v, calls %d → %d", n, err, calls, ai.calls)
	}

	// A provider outage leaves the store for tomorrow.
	if _, err := pool.Exec(ctx, `UPDATE store SET logo_state = NULL, logo_checked_at = NULL WHERE id = $1`, ids["Mom's kitchen"]); err != nil {
		t.Fatal(err)
	}
	svc.d.Finder = &Finder{Fetch: web(t), LLM: &fakeLLM{err: llm.ErrUpstream}}
	if _, err := svc.Run(ctx); err != nil {
		t.Fatal(err)
	}
	var checked *time.Time
	var st *string
	if err := pool.QueryRow(ctx, `SELECT logo_state, logo_checked_at FROM store WHERE id = $1`, ids["Mom's kitchen"]).Scan(&st, &checked); err != nil {
		t.Fatal(err)
	}
	if st != nil || checked == nil {
		t.Fatalf("after outage: state %v, checked %v", st, checked)
	}

	// Turned off: nothing runs.
	if err := store.Set(ctx, FlagEnabled.Key(), json.RawMessage(`false`), nil); err != nil {
		t.Fatal(err)
	}
	if n, err := svc.Run(ctx); err != nil || n != 0 {
		t.Fatalf("off: %d, %v", n, err)
	}
}
