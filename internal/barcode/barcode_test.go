package barcode_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/barcode"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

// offServer serves the testdata/off fixtures by code and counts calls.
type offServer struct {
	*httptest.Server
	mu    sync.Mutex
	calls int
	ua    string
	// status overrides the answer for every code (429, 500).
	status int
}

func newOFF(t *testing.T) *offServer {
	t.Helper()
	o := &offServer{}
	o.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		o.mu.Lock()
		o.calls++
		o.ua = r.Header.Get("User-Agent")
		status := o.status
		o.mu.Unlock()
		if status != 0 {
			w.Header().Set("Retry-After", "30")
			w.WriteHeader(status)
			return
		}
		if !strings.Contains(r.URL.RawQuery, "product_type=all") || !strings.Contains(r.URL.RawQuery, "fields=code,product_type,product_name") {
			t.Errorf("no fields list: %s", r.URL)
		}
		file := map[string]string{
			"/api/v3/product/0068700115202": "found.json",
			"/api/v3/product/0055000123457": "french.json",
			"/api/v3/product/0037000127864": "product.json",
		}[r.URL.Path]
		if file == "" {
			w.WriteHeader(http.StatusNotFound)
			b, _ := os.ReadFile("testdata/off/notfound.json")
			_, _ = w.Write(b)
			return
		}
		b, err := os.ReadFile("testdata/off/" + file)
		if err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(b)
	}))
	t.Cleanup(o.Close)
	return o
}

func (o *offServer) n() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.calls
}

// upcServer is a fake UPCitemdb: one known UPC.
type upcServer struct {
	*httptest.Server
	mu     sync.Mutex
	calls  []string
	status int
}

func newUPC(t *testing.T) *upcServer {
	t.Helper()
	u := &upcServer{}
	u.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u.mu.Lock()
		u.calls = append(u.calls, r.URL.Query().Get("upc"))
		status := u.status
		u.mu.Unlock()
		if r.Header.Get("user_key") != "" {
			t.Error("trial lookups send no key")
		}
		switch {
		case status != 0:
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"code":"EXCEED_LIMIT","message":"Rate limit exceeded"}`))
		case r.URL.Query().Get("upc") == "072613460052":
			b, _ := os.ReadFile("testdata/upcitemdb/found.json")
			_, _ = w.Write(b)
		default:
			_, _ = w.Write([]byte(`{"code":"OK","total":0,"offset":0,"items":[]}`))
		}
	}))
	t.Cleanup(u.Close)
	return u
}

func (u *upcServer) n() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.calls)
}

// fakeImages records saves and grants.
type fakeImages struct {
	mu     sync.Mutex
	saves  int
	fail   bool
	grants map[string]bool
}

func (f *fakeImages) Save(_ context.Context, hh uuid.UUID, url string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.saves++
	if f.fail {
		return "", errors.New("image too large")
	}
	if !strings.HasPrefix(url, "https://images.openfoodfacts.org/") && !strings.HasPrefix(url, "https://images.openproductsfacts.org/") {
		return "", errors.New("bad url")
	}
	f.grants[hh.String()] = true
	return strings.Repeat("a", 64), nil
}

func (f *fakeImages) Grant(_ context.Context, hh uuid.UUID, _ string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.grants[hh.String()] = true
	return true, nil
}

type env struct {
	pool   *pgxpool.Pool
	store  *settings.Store
	off    *offServer
	upc    *upcServer
	images *fakeImages
	svc    *barcode.Service
	cmds   *commands.Service
	hh     uuid.UUID
	ctx    context.Context
	now    time.Time
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testdb.New(t)
	if err := catalog.Seed(t.Context(), pool); err != nil {
		t.Fatal(err)
	}
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Load(t.Context()); err != nil {
		t.Fatal(err)
	}
	e := &env{pool: pool, store: store, off: newOFF(t), upc: newUPC(t), images: &fakeImages{grants: map[string]bool{}}, now: time.Now()}
	raw, _ := json.Marshal(e.off.URL)
	if err := store.Set(t.Context(), barcode.SettingOFFBaseURL.Key(), raw, nil); err != nil {
		t.Fatal(err)
	}
	e.svc = barcode.New(barcode.Deps{
		Pool: pool, Settings: store, Res: resolve.Resolver{}, Images: e.images,
		OFF: barcode.Chain{Settings: store, Sources: map[string]barcode.Fetcher{
			barcode.SourceNameOpenFacts: barcode.NewOFF(nil, func() string { return barcode.SettingOFFBaseURL.Get(store) }, "Stockpot/test (+https://stockpot.example)"),
			barcode.SourceNameUPCItemDB: barcode.NewUPCItemDB(nil, func() string { return "" }, e.upc.URL+"/prod/trial/lookup"),
		}},
		Now: func() time.Time { return e.now },
	})
	reg := commands.NewRegistry()
	catalog.Register(reg, resolve.Resolver{})
	barcode.Register(reg)
	e.cmds = commands.NewService(pool, reg)
	e.hh = e.household(t)
	e.ctx = as(t.Context(), e.hh)
	return e
}

func (e *env) household(t *testing.T) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := e.pool.QueryRow(t.Context(), `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Home') RETURNING id`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func as(ctx context.Context, hh uuid.UUID) context.Context {
	return identity.WithPrincipal(ctx, &identity.Principal{UserID: uuid.New(), Status: identity.StatusActive, HouseholdID: hh})
}

func (e *env) apply(ctx context.Context, t *testing.T, hh uuid.UUID, typ string, payload map[string]any) commands.Result {
	t.Helper()
	b, _ := json.Marshal(payload)
	rs, err := e.cmds.Apply(ctx, hh, []commands.Command{{ID: uuid.New(), Type: typ, Payload: b, ClientTime: time.Now()}})
	if err != nil {
		t.Fatal(err)
	}
	return rs[0]
}

func (e *env) product(t *testing.T, name string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	if r := e.apply(e.ctx, t, e.hh, "catalog.product.create", map[string]any{"id": id, "name": name}); r.Status != commands.StatusApplied {
		t.Fatalf("create product: %+v", r.Problem)
	}
	return id
}

func (e *env) lookup(t *testing.T, raw string) barcode.Result {
	t.Helper()
	r, err := e.svc.Lookup(e.ctx, e.hh, raw, "")
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestLookupFoundThenCached(t *testing.T) {
	e := newEnv(t)
	r := e.lookup(t, "068700115202")
	if r.Source != barcode.SourceOFF || r.Status != barcode.StatusFound || r.Info == nil {
		t.Fatalf("first lookup: %+v", r)
	}
	if r.Info.Name != "Partly skimmed milk 2%" || *r.Info.Brand != "Lactantia" || *r.Info.Qty != "2" || *r.Info.Unit != "l" {
		t.Fatalf("info: %+v", r.Info)
	}
	if r.Info.ImageRef == nil || e.images.saves != 1 {
		t.Fatalf("image not saved: %+v, saves %d", r.Info.ImageRef, e.images.saves)
	}
	if r.Suggestion == nil || r.Suggestion.IngredientID == nil || *r.Suggestion.Ingredient == "" {
		t.Fatalf("suggestion: %+v", r.Suggestion)
	}
	if !strings.HasPrefix(e.off.ua, "Stockpot/") {
		t.Fatalf("user agent %q", e.off.ua)
	}
	// Second time (another household): from the cache, image granted, not fetched again.
	other := e.household(t)
	r2, err := e.svc.Lookup(as(t.Context(), other), other, "0068700115202", "ean_13")
	if err != nil {
		t.Fatal(err)
	}
	if r2.Source != barcode.SourceCache || r2.Status != barcode.StatusFound || e.off.n() != 1 || e.images.saves != 1 || !e.images.grants[other.String()] {
		t.Fatalf("second lookup: %+v, calls %d saves %d", r2, e.off.n(), e.images.saves)
	}
	// After the cache lifetime it asks again.
	e.now = e.now.Add(181 * 24 * time.Hour)
	if r := e.lookup(t, "068700115202"); r.Source != barcode.SourceOFF || e.off.n() != 2 {
		t.Fatalf("stale lookup: %+v", r)
	}
}

func TestLookupImageFailureBacksOff(t *testing.T) {
	e := newEnv(t)
	e.images.fail = true
	if r := e.lookup(t, "068700115202"); r.Status != barcode.StatusFound || r.Info.ImageRef != nil || e.images.saves != 1 {
		t.Fatalf("first lookup: %+v saves %d", r, e.images.saves)
	}
	if r := e.lookup(t, "068700115202"); r.Info.ImageRef != nil || e.images.saves != 1 {
		t.Fatalf("retried the image at once: saves %d", e.images.saves)
	}
	e.images.fail = false
	e.now = e.now.Add(25 * time.Hour)
	if r := e.lookup(t, "068700115202"); r.Info.ImageRef == nil || e.images.saves != 2 {
		t.Fatalf("no retry after a day: %+v saves %d", r.Info, e.images.saves)
	}
}

func TestLookupFrenchOnly(t *testing.T) {
	e := newEnv(t)
	r := e.lookup(t, "055000123457")
	if r.Status != barcode.StatusFound || r.Info.Name != "Haricots noirs" || *r.Info.Qty != "540" || *r.Info.Unit != "ml" {
		t.Fatalf("french product: %+v %+v", r, r.Info)
	}
	if r.Info.ImageRef != nil {
		t.Fatal("no image expected")
	}
}

func TestLookupNotFoundCached30Days(t *testing.T) {
	e := newEnv(t)
	for range 2 {
		if r := e.lookup(t, "4006381333931"); r.Status != barcode.StatusNotFound || r.Suggestion != nil {
			t.Fatalf("lookup: %+v", r)
		}
	}
	if e.off.n() != 1 {
		t.Fatalf("calls = %d, want 1 (not found is cached)", e.off.n())
	}
	e.now = e.now.Add(31 * 24 * time.Hour)
	e.lookup(t, "4006381333931")
	if e.off.n() != 2 {
		t.Fatalf("calls = %d, want a retry after 30 days", e.off.n())
	}
}

func TestLookupErrorsAndRateLimit(t *testing.T) {
	e := newEnv(t)
	// One source, so its failures are the lookup's (a second source's clean miss makes a partial miss).
	if err := e.store.Set(t.Context(), barcode.SettingSources.Key(), json.RawMessage(`"openfacts"`), nil); err != nil {
		t.Fatal(err)
	}
	e.off.status = http.StatusInternalServerError
	if r := e.lookup(t, "4006381333931"); r.Status != barcode.StatusError {
		t.Fatalf("5xx: %+v", r)
	}
	e.lookup(t, "4006381333931")
	if e.off.n() != 1 {
		t.Fatalf("errors are cached for an hour: %d calls", e.off.n())
	}
	e.now = e.now.Add(61 * time.Minute)
	e.off.status = http.StatusTooManyRequests
	if r := e.lookup(t, "4006381333931"); r.Status != barcode.StatusError {
		t.Fatalf("429: %+v", r)
	}
	// 429 pauses the client: the next code doesn't reach OFF at all.
	e.off.status = 0
	before := e.off.n()
	if r := e.lookup(t, "068700115202"); r.Status != barcode.StatusError || e.off.n() != before {
		t.Fatalf("paused client still called OFF: %+v (%d → %d)", r, before, e.off.n())
	}
}

func TestLookupSkipsStoreLabelsAndFlag(t *testing.T) {
	e := newEnv(t)
	if r := e.lookup(t, "212345012994"); r.Source != barcode.SourceNone || r.Status != barcode.StatusSkipped || r.Code.Key != "store-local:212345" {
		t.Fatalf("store label: %+v", r)
	}
	if err := e.store.Set(t.Context(), barcode.FlagLookup.Key(), json.RawMessage("false"), nil); err != nil {
		t.Fatal(err)
	}
	if r := e.lookup(t, "068700115202"); r.Status != barcode.StatusSkipped {
		t.Fatalf("flag off: %+v", r)
	}
	if e.off.n() != 0 {
		t.Fatal("OFF called")
	}
	if _, err := e.svc.Lookup(e.ctx, e.hh, "068700115205", ""); !errors.Is(err, barcode.ErrCheckDigit) {
		t.Fatalf("bad check digit: %v", err)
	}
}

func TestLinkMemoryRelinkUnlink(t *testing.T) {
	e := newEnv(t)
	milk, cream := e.product(t, "Milk 2%"), e.product(t, "Cream")
	link := uuid.New()
	if r := e.apply(e.ctx, t, e.hh, "catalog.barcode.link", map[string]any{"id": link, "productId": milk, "code": "0068700115202"}); r.Status != commands.StatusApplied {
		t.Fatalf("link: %+v", r.Problem)
	}
	r := e.lookup(t, "068700115202")
	if r.Source != barcode.SourceMemory || r.Product == nil || r.Product.ID != milk || e.off.n() != 0 {
		t.Fatalf("memory: %+v", r)
	}
	// Store labels are remembered by their item part, whatever the price.
	label := uuid.New()
	e.apply(e.ctx, t, e.hh, "catalog.barcode.link", map[string]any{"id": label, "productId": cream, "code": "store-local:212345"})
	if r := e.lookup(t, "212345099995"); r.Source != barcode.SourceMemory || r.Product.ID != cream {
		t.Fatalf("store label memory: %+v", r)
	}
	// Relinking the code moves it: one live row per code.
	e.apply(e.ctx, t, e.hh, "catalog.barcode.link", map[string]any{"id": uuid.New(), "productId": cream, "code": "00068700115202"})
	var live int
	if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM product_barcode WHERE code = '00068700115202' AND deleted_at IS NULL`).Scan(&live); err != nil || live != 1 {
		t.Fatalf("live rows %d (%v)", live, err)
	}
	if r := e.lookup(t, "068700115202"); r.Product.ID != cream {
		t.Fatalf("relink: %+v", r.Product)
	}
	// Unlink, and unlink again (already gone) is fine.
	for range 2 {
		if r := e.apply(e.ctx, t, e.hh, "catalog.barcode.unlink", map[string]any{"id": label}); r.Status != commands.StatusApplied {
			t.Fatalf("unlink: %+v", r.Problem)
		}
	}
	// Another household can't link to this household's product or reuse its row id.
	other := e.household(t)
	octx := as(t.Context(), other)
	if r := e.apply(octx, t, other, "catalog.barcode.link", map[string]any{"id": uuid.New(), "productId": milk, "code": "4006381333931"}); r.Status != commands.StatusRejected {
		t.Fatalf("foreign product: %+v", r)
	}
	if r := e.apply(e.ctx, t, e.hh, "catalog.barcode.link", map[string]any{"id": uuid.New(), "productId": milk, "code": "4006381333932"}); r.Status != commands.StatusRejected {
		t.Fatalf("bad code accepted: %+v", r)
	}
}

func TestLearn(t *testing.T) {
	e := newEnv(t)
	milk, cream := e.product(t, "Milk 2%"), e.product(t, "Cream")
	e.lookup(t, "068700115202") // caches the OFF answer; the fake stores image "aaa…"
	ref := strings.Repeat("a", 64)
	if _, err := e.pool.Exec(t.Context(), `INSERT INTO blob_owner (ref, household_id, size, content_type, width, height)
		VALUES ($1, $2, 10, 'image/jpeg', 1, 1)`, ref, e.hh); err != nil {
		t.Fatal(err)
	}
	tx, err := e.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(t.Context()) }()
	for _, p := range []uuid.UUID{milk, milk, cream} {
		if err := barcode.Learn(t.Context(), tx, e.hh, uuid.New(), p, "00068700115202"); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	var product uuid.UUID
	if err := tx.QueryRow(t.Context(), `SELECT count(*), min(product_id::text)::uuid FROM product_barcode WHERE household_id = $1 AND deleted_at IS NULL`, e.hh).Scan(&n, &product); err != nil {
		t.Fatal(err)
	}
	if n != 1 || product != cream {
		t.Fatalf("rows %d product %v", n, product)
	}
	// The products took the OFF details they lacked.
	var img, brand, pkg, qty, unit, off *string
	if err := tx.QueryRow(t.Context(), `SELECT image_blob, brand, package, default_qty::text, default_unit, off_code FROM product WHERE id = $1`, milk).
		Scan(&img, &brand, &pkg, &qty, &unit, &off); err != nil {
		t.Fatal(err)
	}
	if img == nil || *img != ref || brand == nil || *brand != "Lactantia" || pkg == nil || *pkg != "2 L" ||
		qty == nil || *qty != "2" || unit == nil || *unit != "l" || off == nil || *off != "00068700115202" {
		t.Fatalf("product details: %v %v %v %v %v %v", img, brand, pkg, qty, unit, off)
	}
	if err := barcode.Learn(t.Context(), tx, e.hh, uuid.New(), cream, "123456"); err != nil { // a text key: memory only
		t.Fatal(err)
	}
	if err := barcode.Learn(t.Context(), tx, e.hh, uuid.New(), cream, "4006381333932"); err == nil {
		t.Fatal("bad check digit learned")
	}
}

// A link (shopping list scan, "link a barcode") fills the product like Learn.
func TestLinkFillsProduct(t *testing.T) {
	e := newEnv(t)
	milk := e.product(t, "Milk 2%")
	e.lookup(t, "068700115202")
	ref := strings.Repeat("a", 64)
	if _, err := e.pool.Exec(t.Context(), `INSERT INTO blob_owner (ref, household_id, size, content_type, width, height)
		VALUES ($1, $2, 10, 'image/jpeg', 1, 1)`, ref, e.hh); err != nil {
		t.Fatal(err)
	}
	if r := e.apply(e.ctx, t, e.hh, "catalog.barcode.link", map[string]any{"id": uuid.New(), "productId": milk, "code": "068700115202"}); r.Status != commands.StatusApplied {
		t.Fatalf("link: %+v", r)
	}
	var img, brand, pkg *string
	if err := e.pool.QueryRow(t.Context(), `SELECT image_blob, brand, package FROM product WHERE id = $1`, milk).Scan(&img, &brand, &pkg); err != nil {
		t.Fatal(err)
	}
	if img == nil || *img != ref || brand == nil || *brand != "Lactantia" || pkg == nil || *pkg != "2 L" {
		t.Fatalf("product details: %v %v %v", img, brand, pkg)
	}
}

func TestStatsAndSweep(t *testing.T) {
	e := newEnv(t)
	e.lookup(t, "068700115202")
	e.lookup(t, "068700115202")
	e.lookup(t, "4006381333931")
	st, err := e.svc.Stats(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if st.Lookups != 3 || st.OFF != 2 || st.Cache != 1 || st.Found != 2 || st.NotFound != 1 || st.CachedOFF != 2 || st.OFFCalls != 2 {
		t.Fatalf("stats %+v", st)
	}
	n, err := e.svc.Sweepers()[0].Sweep(t.Context(), time.Now().Add(time.Hour))
	if err != nil || n != 3 {
		t.Fatalf("swept %d (%v)", n, err)
	}
}

func TestLookupOpenProductsFacts(t *testing.T) {
	e := newEnv(t)
	r := e.lookup(t, "037000127864")
	if r.Status != barcode.StatusFound || r.Info == nil || r.Info.Name != "Detergent" || r.Provider == nil || *r.Provider != barcode.ProviderOPF {
		t.Fatalf("detergent: %+v", r)
	}
	if r.Info.ImageRef == nil || slices.Contains(r.Info.Categories, "en:Open-products-facts") || e.upc.n() != 0 {
		t.Fatalf("info %+v, upc calls %d", r.Info, e.upc.n())
	}
	// From the cache it still says where it came from.
	if r := e.lookup(t, "037000127864"); r.Source != barcode.SourceCache || r.Provider == nil || *r.Provider != barcode.ProviderOPF {
		t.Fatalf("cached: %+v", r)
	}
}

func TestLookupUPCItemDBFallback(t *testing.T) {
	e := newEnv(t)
	r := e.lookup(t, "072613460052")
	if r.Status != barcode.StatusFound || r.Provider == nil || *r.Provider != barcode.ProviderUPCItemDB {
		t.Fatalf("lookup: %+v", r)
	}
	if r.Info.Name != "Sunlight Laundry Detergent, Original Fresh, 2.03 L" || *r.Info.Brand != "Sunlight" ||
		*r.Info.Qty != "2.03" || *r.Info.Unit != "l" || r.Info.ImageRef != nil || r.Info.Categories[len(r.Info.Categories)-1] != "en:laundry-detergent" {
		t.Fatalf("info: %+v", r.Info)
	}
	if e.off.n() != 1 || e.upc.n() != 1 || e.upc.calls[0] != "072613460052" {
		t.Fatalf("calls off %d upc %v", e.off.n(), e.upc.calls)
	}
	// UPCitemdb rate limited and OFF doesn't know it: a miss cached for a day only.
	e.upc.status = http.StatusTooManyRequests
	if r := e.lookup(t, "4006381333931"); r.Status != barcode.StatusNotFound {
		t.Fatalf("rate limited: %+v", r)
	}
	offCalls := e.off.n()
	if r := e.lookup(t, "4006381333931"); r.Source != barcode.SourceCache || e.off.n() != offCalls {
		t.Fatalf("partial miss not cached: %+v", r)
	}
	e.now = e.now.Add(25 * time.Hour)
	e.upc.status = 0
	if r := e.lookup(t, "4006381333931"); r.Source != barcode.SourceOFF || e.off.n() != offCalls+1 {
		t.Fatalf("partial miss kept past a day: %+v", r)
	}
	// Sources are a setting: openfacts only never asks UPCitemdb.
	e.upc.status = 0
	if err := e.store.Set(t.Context(), barcode.SettingSources.Key(), json.RawMessage(`"openfacts"`), nil); err != nil {
		t.Fatal(err)
	}
	before := e.upc.n()
	if r := e.lookup(t, "055000123457"); r.Status != barcode.StatusFound || e.upc.n() != before {
		t.Fatalf("openfacts only: %+v, upc %d → %d", r, before, e.upc.n())
	}
	if err := e.store.Set(t.Context(), barcode.SettingSources.Key(), json.RawMessage(`"openfacts,amazon"`), nil); err == nil {
		t.Fatal("unknown source accepted")
	}
	// No sources: not looked up, nothing cached.
	if err := e.store.Set(t.Context(), barcode.SettingSources.Key(), json.RawMessage(`""`), nil); err != nil {
		t.Fatal(err)
	}
	if r := e.lookup(t, "0068700115202"); r.Status != barcode.StatusSkipped {
		t.Fatalf("no sources: %+v", r)
	}
}

func TestVotes(t *testing.T) {
	e := newEnv(t)
	gain := e.product(t, "Gain detergent")
	link := uuid.New()
	e.apply(e.ctx, t, e.hh, "catalog.barcode.link", map[string]any{"id": link, "productId": gain, "code": "00037000127864"})
	// A store label is the household's own business: no vote.
	e.apply(e.ctx, t, e.hh, "catalog.barcode.link", map[string]any{"id": uuid.New(), "productId": gain, "code": "store-local:212345"})

	// Two more households: one agrees (another spelling), one doesn't (via Learn).
	agree, other := e.household(t), e.household(t)
	actx, octx := as(t.Context(), agree), as(t.Context(), other)
	p2 := uuid.New()
	e.apply(actx, t, agree, "catalog.product.create", map[string]any{"id": p2, "name": "gain Detergent"})
	e.apply(actx, t, agree, "catalog.barcode.link", map[string]any{"id": uuid.New(), "productId": p2, "code": "037000127864"})
	p3 := uuid.New()
	e.apply(octx, t, other, "catalog.product.create", map[string]any{"id": p3, "name": "Paper towels"})
	tx, err := e.pool.Begin(octx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(t.Context()) }()
	if err := barcode.Learn(octx, tx, other, uuid.New(), p3, "00037000127864"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(octx); err != nil {
		t.Fatal(err)
	}

	vs, err := e.svc.Votes(t.Context(), 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(vs) != 1 || vs[0].Code != "00037000127864" || vs[0].Households != 3 || len(vs[0].Answers) != 2 ||
		vs[0].Answers[0].Votes != 2 || vs[0].Answers[1].Name != "Paper towels" {
		t.Fatalf("votes %+v", vs)
	}
	st, err := e.svc.Stats(t.Context())
	if err != nil || st.VotedCodes != 1 || st.Disputed != 1 {
		t.Fatalf("stats %+v %v", st, err)
	}
	// A deleted product's vote doesn't count.
	e.apply(octx, t, other, "catalog.product.delete", map[string]any{"id": p3})
	if vs, _ := e.svc.Votes(t.Context(), 10); vs[0].Households != 2 || len(vs[0].Answers) != 1 {
		t.Fatalf("after delete %+v", vs)
	}
	// Unlinking takes the household's vote back.
	e.apply(e.ctx, t, e.hh, "catalog.barcode.unlink", map[string]any{"id": link})
	if vs, _ := e.svc.Votes(t.Context(), 10); vs[0].Households != 1 {
		t.Fatalf("after unlink %+v", vs)
	}
}
