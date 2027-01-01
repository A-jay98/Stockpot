package receipt

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/capture"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/inventory"
	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/media"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/shopping"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

// fakeLLM answers by feature; a missing feature is ErrUnavailable.
type fakeLLM struct {
	mu      sync.Mutex
	replies map[string]func(llm.Request) (llm.Response, error)
	asked   []llm.Request
	// back, when set, makes the fake a router that expects quota then.
	back time.Time
}

func (f *fakeLLM) Complete(_ context.Context, req llm.Request) (llm.Response, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, req)
	if fn, ok := f.replies[req.Feature.Name]; ok {
		return fn(req)
	}
	return llm.Response{}, llm.ErrUnavailable
}

func (f *fakeLLM) Headroom(context.Context, llm.Needs) (bool, time.Time) { return false, f.back }

func (f *fakeLLM) features() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, r := range f.asked {
		out = append(out, r.Feature.Name)
	}
	return out
}

func reply(r Receipt) func(llm.Request) (llm.Response, error) {
	return func(req llm.Request) (llm.Response, error) {
		b, _ := json.Marshal(r)
		if req.Sanitize != nil { // as the router does
			b = req.Sanitize(b)
		}
		if req.Check != nil {
			if err := req.Check(b); err != nil {
				return llm.Response{}, llm.ErrBadOutput
			}
		}
		return llm.Response{JSON: b, Provider: "fake", Model: "fake-1"}, nil
	}
}

type fakeOCR struct {
	text string
	err  error
	n    int
}

func (o *fakeOCR) Text(context.Context, []byte) (string, error) { o.n++; return o.text, o.err }
func (o *fakeOCR) Status(context.Context) OCRStatus {
	return OCRStatus{Available: o.err == nil, Version: "5.5.0", Langs: []string{"eng", "fra"}}
}

type env struct {
	pool  *pgxpool.Pool
	store *settings.Store
	llm   *fakeLLM
	ocr   *fakeOCR
	blobs *blob.FS
	svc   *Service
	cmds  *commands.Service
	hh    uuid.UUID
	ctx   context.Context
	loc   map[string]uuid.UUID
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testdb.New(t)
	ctx := t.Context()
	if err := catalog.Seed(ctx, pool); err != nil {
		t.Fatal(err)
	}
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Load(ctx); err != nil {
		t.Fatal(err)
	}
	blobs, err := blob.NewFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e := &env{pool: pool, store: store, llm: &fakeLLM{replies: map[string]func(llm.Request) (llm.Response, error){}}, ocr: &fakeOCR{}, blobs: blobs, loc: map[string]uuid.UUID{}}
	e.svc = New(Deps{
		Pool: pool, Settings: store, LLM: e.llm, Blobs: blobs, Photos: media.New(pool, blobs), OCR: e.ocr, Resolver: resolve.Resolver{},
		Now: func() time.Time { return fixtureNow },
	})
	capt := capture.New(capture.Deps{Pool: pool, Settings: store, Resolver: resolve.Resolver{}, Aliases: e.svc, Receipts: e.svc})
	jc, err := jobs.New(jobs.Deps{Pool: pool, Settings: store, Workers: []func(*river.Workers) error{capt.Registrar()}, Queues: capture.Queues()})
	if err != nil {
		t.Fatal(err)
	}
	e.svc.Attach(jc)
	capt.Attach(jc)
	reg := commands.NewRegistry()
	catalog.Register(reg, resolve.Resolver{})
	inventory.Register(reg, resolve.Resolver{}, func(ctx context.Context, tx pgx.Tx, hh, product uuid.UUID, store *uuid.UUID, at time.Time, qty, unit *string) error {
		return shopping.RecordPurchase(ctx, tx, hh, product, store, uuid.Nil, at, qty, unit)
	})
	shopping.Register(reg, resolve.Resolver{})
	capt.Register(reg)
	e.cmds = commands.NewService(pool, reg)
	if err := pool.QueryRow(ctx, `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Home') RETURNING id`).Scan(&e.hh); err != nil {
		t.Fatal(err)
	}
	e.ctx = identity.WithPrincipal(ctx, &identity.Principal{UserID: uuid.New(), Status: identity.StatusActive, HouseholdID: e.hh})
	rows, _ := pool.Query(ctx, `SELECT kind, id FROM location WHERE household_id = $1`, e.hh)
	for rows.Next() {
		var k string
		var id uuid.UUID
		_ = rows.Scan(&k, &id)
		e.loc[k] = id
	}
	rows.Close()
	return e
}

func (e *env) set(t *testing.T, key, val string) {
	t.Helper()
	if err := e.store.Set(t.Context(), key, json.RawMessage(val), nil); err != nil {
		t.Fatal(err)
	}
}

func (e *env) do(t *testing.T, typ string, payload any) {
	t.Helper()
	b, _ := json.Marshal(payload)
	rs, err := e.cmds.Apply(e.ctx, e.hh, []commands.Command{{ID: uuid.New(), Type: typ, Payload: b, ClientTime: time.Now()}})
	if err != nil {
		t.Fatal(err)
	}
	if rs[0].Status != commands.StatusApplied {
		t.Fatalf("%s: %+v %v", typ, rs[0], rs[0].Problem)
	}
}

func (e *env) product(t *testing.T, name string) uuid.UUID {
	id := uuid.New()
	e.do(t, "catalog.product.create", map[string]any{"id": id, "name": name})
	return id
}

func (e *env) storeNamed(t *testing.T, name string) uuid.UUID {
	id := uuid.New()
	e.do(t, "catalog.store.create", map[string]any{"id": id, "name": name})
	return id
}

// receipt stores a photo and a queued receipt capture of it.
func (e *env) receipt(t *testing.T) uuid.UUID {
	t.Helper()
	ref, size, err := e.blobs.Put(t.Context(), bytes.NewReader(append([]byte("\xff\xd8\xff\xe0\x00\x10JFIF\x00"), []byte(uuid.NewString())...)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.pool.Exec(t.Context(), `INSERT INTO blob_owner (ref, household_id, size, content_type, width, height) VALUES ($1, $2, $3, 'image/jpeg', 10, 10)`, string(ref), e.hh, size); err != nil {
		t.Fatal(err)
	}
	id := uuid.Must(uuid.NewV7())
	e.do(t, "capture.create", map[string]any{"id": id, "kind": "receipt", "blobRefs": []string{string(ref)}})
	return id
}

func (e *env) read(t *testing.T, id uuid.UUID, attempt int) error {
	t.Helper()
	return e.svc.ReadReceipt(t.Context(), &river.Job[capture.ReceiptArgs]{
		JobRow: &rivertype.JobRow{ID: 1, Attempt: attempt, MaxAttempts: 3}, Args: capture.ReceiptArgs{CaptureID: id},
	})
}

type capRow struct {
	Status  string
	Code    string
	Store   *uuid.UUID
	Text    *string
	Summary map[string]any
}

func (e *env) capture(t *testing.T, id uuid.UUID) capRow {
	t.Helper()
	var c capRow
	var errJSON, sum []byte
	if err := e.pool.QueryRow(t.Context(), `SELECT status, error, store_id, store_text, summary FROM capture WHERE id = $1`, id).
		Scan(&c.Status, &errJSON, &c.Store, &c.Text, &sum); err != nil {
		t.Fatal(err)
	}
	var p problem
	_ = json.Unmarshal(errJSON, &p)
	c.Code = p.Code
	_ = json.Unmarshal(sum, &c.Summary)
	return c
}

type lineRow struct {
	ID         uuid.UUID
	Raw        string
	Name       *string
	Qty, Unit  *string
	Count      int
	Kind       string
	Product    *uuid.UUID
	Ingredient *uuid.UUID
	Source     string
	State      string
	Location   *uuid.UUID
	Split      map[string]any
}

func (e *env) lines(t *testing.T, id uuid.UUID) map[string]lineRow {
	t.Helper()
	rows, err := e.pool.Query(t.Context(), `SELECT id, raw, name, qty::text, unit, count, kind, product_id, ingredient_id, match_source, state, location_id, split
		FROM capture_line WHERE capture_id = $1 ORDER BY n`, id)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]lineRow{}
	for rows.Next() {
		var l lineRow
		var split []byte
		if err := rows.Scan(&l.ID, &l.Raw, &l.Name, &l.Qty, &l.Unit, &l.Count, &l.Kind, &l.Product, &l.Ingredient, &l.Source, &l.State, &l.Location, &split); err != nil {
			t.Fatal(err)
		}
		_ = json.Unmarshal(split, &l.Split)
		out[l.Raw] = l
	}
	return out
}

var visionReceipt = Receipt{
	IsReceipt: true, Store: "NO FRILLS", PurchasedAt: "2026-11-28", Currency: "CAD", TotalCents: 4910,
	Lines: []Line{
		{Raw: "PC BLK BEANS 540ML", Name: "Black beans", Qty: "540", Unit: "ml", Count: 2, PriceCents: 398, Kind: KindFood},
		{Raw: "LN GRND BEEF 2KG", Name: "Ground beef, lean", Qty: "2", Unit: "kg", Count: 1, PriceCents: 1799, Kind: KindFood},
		{Raw: "MCCAIN FRIES 1KG", Name: "Frozen fries", Qty: "1", Unit: "kg", Count: 1, PriceCents: 497, Kind: KindFood},
		{Raw: "BAG FEE", Name: "", Count: 1, PriceCents: 25, Kind: KindNotFood},
		{Raw: "VISA ************4821", Name: "", Count: 1, Kind: KindNotFood},
		{Raw: "SC CHIPS ??", Name: "", Count: 1, PriceCents: 329, Kind: KindUnclear},
		{Raw: "#4471 ?? XQ", Name: "", Count: 1, PriceCents: 129, Kind: KindUnclear},
	},
}

func TestVisionReadMatchesLines(t *testing.T) {
	e := newEnv(t)
	beans := e.product(t, "Black beans")
	nf := e.storeNamed(t, "No Frills Danforth")
	e.storeNamed(t, "Costco")
	e.llm.replies[FeatureVision.Name] = reply(visionReceipt)
	id := e.receipt(t)
	if err := e.read(t, id, 1); err != nil {
		t.Fatal(err)
	}
	c := e.capture(t, id)
	if c.Status != capture.StatusReview || c.Store == nil || *c.Store != nf || c.Text == nil || *c.Text != "NO FRILLS" {
		t.Fatalf("capture = %+v", c)
	}
	if c.Summary["lines"] != float64(6) || c.Summary["total_cents"] != float64(4910) || c.Summary["skipped"] != float64(1) || c.Summary["needs_you"] != float64(1) {
		t.Errorf("summary = %v", c.Summary)
	}
	ls := e.lines(t, id)
	if _, ok := ls["VISA ************4821"]; ok {
		t.Error("a payment line was stored")
	}
	var logged bool
	if err := e.pool.QueryRow(t.Context(), `SELECT EXISTS (SELECT 1 FROM capture_log WHERE capture_id = $1 AND response LIKE '%4821%')`, id).Scan(&logged); err != nil || logged {
		t.Errorf("a payment line was logged: %v %v", logged, err)
	}
	if l := ls["PC BLK BEANS 540ML"]; l.Product == nil || *l.Product != beans || l.Source != SourceLLM || l.Count != 2 || l.State != stateProposed {
		t.Errorf("beans = %+v", l)
	}
	beef := ls["LN GRND BEEF 2KG"]
	if beef.Ingredient == nil || beef.Product != nil || beef.Name == nil || *beef.Name != "Ground beef, lean" {
		t.Errorf("beef = %+v", beef)
	}
	if beef.Split["suggested"] != float64(4) || beef.Split["parts"] != float64(1) || beef.Split["location_id"] != e.loc["freezer"].String() {
		t.Errorf("beef split = %v", beef.Split)
	}
	if fries := ls["MCCAIN FRIES 1KG"]; fries.Location == nil || *fries.Location != e.loc["freezer"] {
		t.Errorf("fries = %+v", fries)
	}
	if bag := ls["BAG FEE"]; bag.State != stateSkipped || bag.Kind != KindNotFood {
		t.Errorf("bag = %+v", bag)
	}
	// The dictionary reads what the model couldn't ("SC" is a store brand).
	if chips := ls["SC CHIPS ??"]; chips.State != stateProposed || chips.Source != SourceRule || chips.Ingredient == nil {
		t.Errorf("chips = %+v", chips)
	}
	if junk := ls["#4471 ?? XQ"]; junk.State != stateNeedsYou || junk.Name != nil || junk.Kind != KindUnclear {
		t.Errorf("junk = %+v", junk)
	}
	if e.ocr.n != 0 {
		t.Error("OCR ran although vision read the receipt")
	}
	// A retry of a finished read changes nothing.
	if err := e.read(t, id, 2); err != nil || len(e.lines(t, id)) != 6 {
		t.Fatalf("re-read: %v", err)
	}
	log, err := e.svc.AdminLog(t.Context(), id)
	if err != nil || len(log) < 3 || log[0].Step != StepRead || log[len(log)-1].Step != StepResult {
		t.Fatalf("log = %+v %v", log, err)
	}
}

// Discounts a model lists at the end are stored right after their items.
func TestDiscountsStoredUnderItems(t *testing.T) {
	e := newEnv(t)
	e.llm.replies[FeatureVision.Name] = reply(Receipt{IsReceipt: true, Lines: []Line{
		{Raw: "OLIVE OIL 2L", ItemNo: "123456", Name: "Olive oil", Count: 1, PriceCents: 2199, Kind: KindFood},
		{Raw: "PEANUT BUTTER", ItemNo: "654321", Name: "Peanut butter", Count: 1, PriceCents: 949, Kind: KindFood},
		{Raw: "0000111222 / 123456", Name: "Discount", Count: 1, PriceCents: -500, Kind: KindNotFood},
	}})
	id := e.receipt(t)
	if err := e.read(t, id, 1); err != nil {
		t.Fatal(err)
	}
	var got []string
	if err := e.pool.QueryRow(t.Context(), `SELECT array_agg(raw ORDER BY n) FROM capture_line WHERE capture_id = $1`, id).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if want := []string{"OLIVE OIL 2L", "0000111222 / 123456", "PEANUT BUTTER"}; !slices.Equal(got, want) {
		t.Errorf("lines = %q, want %q", got, want)
	}
}

func TestCommitTeachesAliases(t *testing.T) {
	e := newEnv(t)
	nf := e.storeNamed(t, "No Frills")
	e.llm.replies[FeatureVision.Name] = reply(visionReceipt)
	first := e.receipt(t)
	if err := e.read(t, first, 1); err != nil {
		t.Fatal(err)
	}
	ls := e.lines(t, first)
	e.do(t, "capture.receipt.save", map[string]any{"id": first, "lines": []map[string]any{
		{"id": ls["PC BLK BEANS 540ML"].ID, "action": "add"}, {"id": ls["LN GRND BEEF 2KG"].ID, "action": "add"},
	}})
	var beef uuid.UUID
	if err := e.pool.QueryRow(t.Context(), `SELECT product_id FROM capture_line WHERE id = $1`, ls["LN GRND BEEF 2KG"].ID).Scan(&beef); err != nil {
		t.Fatal(err)
	}
	var n int
	_ = e.pool.QueryRow(t.Context(), `SELECT count(*) FROM receipt_alias WHERE household_id = $1 AND (store_id = $2 OR store_id IS NULL)`, e.hh, nf).Scan(&n)
	if n != 4 {
		t.Fatalf("aliases = %d, want 4 (2 lines × store and any store)", n)
	}

	// The next receipt is read by OCR and rules only: memory still matches.
	e.set(t, SettingMode.Key(), `"ocr_only"`)
	e.ocr.text = "NO FRILLS\n06038396221 LN GRND BEEF 2KG   MRJ 18.49\nKIWI GOLD  0.99\nTOTAL 19.48\n"
	second := e.receipt(t)
	if err := e.read(t, second, 1); err != nil {
		t.Fatal(err)
	}
	ls2 := e.lines(t, second)
	if l := ls2["LN GRND BEEF 2KG"]; l.Product == nil || *l.Product != beef || l.Source != SourceMemory {
		t.Errorf("remembered beef = %+v", l)
	}
	if len(e.llm.features()) != 1 {
		t.Errorf("ocr_only asked the LLM: %v", e.llm.features())
	}
}

func TestOCRFallbacks(t *testing.T) {
	text, err := os.ReadFile("testdata/receipts/nofrills.txt")
	if err != nil {
		t.Fatal(err)
	}
	t.Run("rules when no model has quota", func(t *testing.T) {
		e := newEnv(t)
		e.ocr.text = string(text)
		id := e.receipt(t)
		if err := e.read(t, id, 1); err != nil {
			t.Fatal(err)
		}
		if c := e.capture(t, id); c.Status != capture.StatusReview || c.Summary["lines"] != float64(10) {
			t.Fatalf("capture = %+v", c)
		}
		if got := strings.Join(e.llm.features(), ","); got != "capture_receipt,capture_receipt_text" {
			t.Errorf("asked %s", got)
		}
		if l := e.lines(t, id)["PC BLK BEANS 540ML"]; l.Source != SourceRule || l.Ingredient == nil {
			t.Errorf("beans = %+v", l)
		}
		log, _ := e.svc.AdminLog(t.Context(), id)
		for _, en := range log {
			if en.Response != nil && strings.Contains(*en.Response, "4821") {
				t.Errorf("card digits logged in %s", en.Step)
			}
		}
	})
	t.Run("text model on OCR text without payment lines", func(t *testing.T) {
		e := newEnv(t)
		e.set(t, SettingMode.Key(), `"ocr_text"`)
		e.ocr.text = string(text)
		var sent string
		e.llm.replies[FeatureText.Name] = func(req llm.Request) (llm.Response, error) {
			sent = req.Messages[1].Text
			return reply(visionReceipt)(req)
		}
		id := e.receipt(t)
		if err := e.read(t, id, 1); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(sent, "4821") || strings.Contains(sent, "OPTIMUM") || !strings.Contains(sent, "BLK BEANS") {
			t.Errorf("sent to the text model:\n%s", sent)
		}
		if l := e.lines(t, id)["MCCAIN FRIES 1KG"]; l.Source != SourceLLM && l.Source != SourceRule {
			t.Errorf("fries = %+v", l)
		}
	})
}

func TestHandBacks(t *testing.T) {
	t.Run("OCR text that is only noise asks for a new photo", func(t *testing.T) {
		e := newEnv(t)
		e.set(t, SettingMode.Key(), `"ocr_text"`)
		e.ocr.text = "kq{ ¥e\n8a BR 4z 7.\n~; pv"
		id := e.receipt(t)
		if err := e.read(t, id, 1); err != nil {
			t.Fatal(err)
		}
		if c := e.capture(t, id); c.Status != capture.StatusNeedsInput || c.Code != probBlurry.Code {
			t.Fatalf("capture = %+v", c)
		}
		if got := e.llm.features(); len(got) != 0 {
			t.Errorf("asked %v about noise", got)
		}
	})
	t.Run("OCR noise waits for the vision model's quota", func(t *testing.T) {
		e := newEnv(t)
		e.ocr.text = "kq{ ¥e"
		e.llm.back = time.Now().Add(time.Hour)
		id := e.receipt(t)
		var snooze *river.JobSnoozeError
		if err := e.read(t, id, 1); !errors.As(err, &snooze) {
			t.Fatalf("err = %v, want a snooze", err)
		}
	})
	t.Run("no vision model and no OCR", func(t *testing.T) {
		e := newEnv(t)
		e.ocr.err = ErrNoOCR
		id := e.receipt(t)
		if err := e.read(t, id, 1); err != nil {
			t.Fatal(err)
		}
		if c := e.capture(t, id); c.Status != capture.StatusNeedsInput || c.Code != probNoReader.Code {
			t.Fatalf("capture = %+v", c)
		}
	})
	t.Run("vision out of quota and no OCR waits", func(t *testing.T) {
		e := newEnv(t)
		e.ocr.err = ErrNoOCR
		e.llm.back = time.Now().Add(time.Hour)
		id := e.receipt(t)
		var snooze *river.JobSnoozeError
		if err := e.read(t, id, 1); !errors.As(err, &snooze) {
			t.Fatalf("err = %v, want a snooze", err)
		}
		if c := e.capture(t, id); c.Status != capture.StatusWaitingQuota {
			t.Fatalf("capture = %+v", c)
		}
		// The live job is snoozed; an admin retry runs it now instead of
		// being skipped as a duplicate.
		q := `UPDATE river_job SET state = 'scheduled', scheduled_at = now() + interval '6 hours' WHERE args->>'capture_id' = $1`
		if tag, err := e.pool.Exec(t.Context(), q, id.String()); err != nil || tag.RowsAffected() != 1 {
			t.Fatalf("snooze job: %v %v", tag, err)
		}
		if err := e.svc.AdminRetry(e.ctx, id); err != nil {
			t.Fatal(err)
		}
		var state string
		if err := e.pool.QueryRow(t.Context(), `SELECT state FROM river_job WHERE args->>'capture_id' = $1`, id.String()).Scan(&state); err != nil || state != "available" {
			t.Fatalf("job state = %q %v", state, err)
		}
	})
	t.Run("not a receipt", func(t *testing.T) {
		e := newEnv(t)
		e.llm.replies[FeatureVision.Name] = reply(Receipt{Lines: []Line{}})
		id := e.receipt(t)
		if err := e.read(t, id, 1); err != nil {
			t.Fatal(err)
		}
		if c := e.capture(t, id); c.Status != capture.StatusNeedsInput || c.Code != probNotRecpt.Code {
			t.Fatalf("capture = %+v", c)
		}
		// The admin can read it again.
		if err := e.svc.AdminRetry(e.ctx, id); err != nil {
			t.Fatal(err)
		}
		if c := e.capture(t, id); c.Status != capture.StatusQueued {
			t.Fatalf("after retry = %+v", c)
		}
		st, err := e.svc.AdminStatus(t.Context())
		if err != nil || st.Kinds["receipt"] != 1 || len(st.Recent) != 1 || !st.OCR.Available {
			t.Fatalf("admin = %+v %v", st, err)
		}
	})
	t.Run("turned off", func(t *testing.T) {
		e := newEnv(t)
		e.llm.replies[FeatureVision.Name] = reply(Receipt{IsReceipt: true, Lines: []Line{{Raw: "MILK 2%", Name: "Milk", Count: 1, Kind: KindFood}}})
		id := e.receipt(t)
		e.set(t, capture.FlagReceipt.Key(), `false`)
		if err := e.read(t, id, 1); err != nil {
			t.Fatal(err)
		}
		if c := e.capture(t, id); c.Status != capture.StatusNeedsInput || c.Code != probOff.Code {
			t.Fatalf("capture = %+v", c)
		}
		// Snapped while off: handed back at once.
		off := e.receipt(t)
		if c := e.capture(t, off); c.Status != capture.StatusNeedsInput || c.Code != probOff.Code {
			t.Fatalf("new capture = %+v", c)
		}
		// Back on: the user reads both again.
		e.set(t, capture.FlagReceipt.Key(), `true`)
		for _, id := range []uuid.UUID{id, off} {
			e.do(t, "capture.receipt.read", map[string]any{"id": id})
			if c := e.capture(t, id); c.Status != capture.StatusQueued || c.Code != "" {
				t.Fatalf("after read again = %+v", c)
			}
			var jobs int
			if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM river_job WHERE args->>'capture_id' = $1 AND state = 'available'`, id.String()).Scan(&jobs); err != nil || jobs != 1 {
				t.Fatalf("jobs = %d %v", jobs, err)
			}
			if err := e.read(t, id, 1); err != nil {
				t.Fatal(err)
			}
			if c := e.capture(t, id); c.Status != capture.StatusReview {
				t.Fatalf("after the read = %+v", c)
			}
			// In review: reading again changes nothing.
			e.do(t, "capture.receipt.read", map[string]any{"id": id})
			if c := e.capture(t, id); c.Status != capture.StatusReview {
				t.Fatalf("read again in review = %+v", c)
			}
		}
	})
}

func TestPhotoRetention(t *testing.T) {
	e := newEnv(t)
	id := e.receipt(t)
	var ref string
	_ = e.pool.QueryRow(t.Context(), `SELECT blob_refs[1] FROM capture WHERE id = $1`, id).Scan(&ref)
	e.do(t, "capture.cancel", map[string]any{"id": id})
	sweep := e.svc.Sweepers()[1]
	if n, err := sweep.Sweep(t.Context(), time.Now().Add(time.Hour)); err != nil || n != 0 {
		t.Fatalf("days 0 must keep photos: %d %v", n, err)
	}
	e.set(t, SettingPhotoDays.Key(), `7`)
	if n, err := sweep.Sweep(t.Context(), time.Now().Add(time.Hour)); err != nil || n != 1 {
		t.Fatalf("sweep: %d %v", n, err)
	}
	if _, err := e.blobs.Open(t.Context(), blob.Ref(ref)); !errors.Is(err, blob.ErrNotFound) {
		t.Errorf("photo still stored: %v", err)
	}
	// Its photos are gone, so it can't be read again.
	if _, err := e.pool.Exec(t.Context(), `UPDATE capture SET status = 'failed' WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.AdminRetry(e.ctx, id); !errors.Is(err, ErrNoPhotos) {
		t.Errorf("retry without photos = %v", err)
	}
}

func TestPhotoRetentionKeepsSharedBytes(t *testing.T) {
	e := newEnv(t)
	id := e.receipt(t)
	var ref string
	_ = e.pool.QueryRow(t.Context(), `SELECT blob_refs[1] FROM capture WHERE id = $1`, id).Scan(&ref)
	// The same bytes are also a product's picture.
	p := e.product(t, "Black beans")
	if tag, err := e.pool.Exec(t.Context(), `UPDATE product SET image_blob = $1 WHERE id = $2`, ref, p); err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("product picture: %v %v", tag, err)
	}
	e.do(t, "capture.cancel", map[string]any{"id": id})
	e.set(t, SettingPhotoDays.Key(), `7`)
	if n, err := e.svc.Sweepers()[1].Sweep(t.Context(), time.Now().Add(time.Hour)); err != nil || n != 1 {
		t.Fatalf("sweep: %d %v", n, err)
	}
	if _, err := e.blobs.Open(t.Context(), blob.Ref(ref)); err != nil {
		t.Errorf("shared photo deleted: %v", err)
	}
}
