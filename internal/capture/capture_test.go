package capture_test

import (
	"context"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/capture"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/inventory"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/shopping"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

type env struct {
	pool *pgxpool.Pool
	set  *settings.Store
	svc  *commands.Service
	hh   uuid.UUID
	ctx  context.Context
	loc  map[string]uuid.UUID
	list uuid.UUID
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
	reg := commands.NewRegistry()
	catalog.Register(reg, resolve.Resolver{})
	inventory.Register(reg, resolve.Resolver{}, func(ctx context.Context, tx pgx.Tx, hh, product uuid.UUID, store *uuid.UUID, at time.Time, qty, unit *string) error {
		return shopping.RecordPurchase(ctx, tx, hh, product, store, uuid.Nil, at, qty, unit)
	})
	shopping.Register(reg, resolve.Resolver{})
	capture.New(capture.Deps{Pool: pool, Settings: store, Resolver: resolve.Resolver{}}).Register(reg)
	e := &env{pool: pool, set: store, svc: commands.NewService(pool, reg), loc: map[string]uuid.UUID{}}
	if err := pool.QueryRow(t.Context(), `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Home') RETURNING id`).Scan(&e.hh); err != nil {
		t.Fatal(err)
	}
	e.ctx = identity.WithPrincipal(t.Context(), &identity.Principal{UserID: uuid.New(), Status: identity.StatusActive, HouseholdID: e.hh})
	rows, err := pool.Query(t.Context(), `SELECT kind, id FROM location WHERE household_id = $1`, e.hh)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var k string
		var id uuid.UUID
		_ = rows.Scan(&k, &id)
		e.loc[k] = id
	}
	rows.Close()
	if err := pool.QueryRow(t.Context(), `SELECT id FROM shopping_list WHERE household_id = $1`, e.hh).Scan(&e.list); err != nil {
		t.Fatal(err)
	}
	return e
}

func cmd(typ string, payload any) commands.Command {
	b, _ := json.Marshal(payload)
	return commands.Command{ID: uuid.New(), Type: typ, Payload: b, ClientTime: time.Now()}
}

func (e *env) apply(t *testing.T, c commands.Command) commands.Result {
	t.Helper()
	rs, err := e.svc.Apply(e.ctx, e.hh, []commands.Command{c})
	if err != nil {
		t.Fatal(err)
	}
	return rs[0]
}

func (e *env) ok(t *testing.T, typ string, p any) {
	t.Helper()
	if r := e.apply(t, cmd(typ, p)); r.Status != commands.StatusApplied {
		t.Fatalf("%s: %+v %v", typ, r, r.Problem)
	}
}

func (e *env) product(t *testing.T, name string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	e.ok(t, "catalog.product.create", map[string]any{"id": id, "name": name})
	return id
}

// capture creates a typed capture with lines and returns its id.
func (e *env) capture(t *testing.T, extra map[string]any, lines ...map[string]any) uuid.UUID {
	t.Helper()
	id := uuid.New()
	p := map[string]any{"id": id, "kind": "text", "lines": lines}
	for k, v := range extra {
		p[k] = v
	}
	e.ok(t, "capture.create", p)
	return id
}

func line(kv ...any) map[string]any {
	l := map[string]any{"id": uuid.New()}
	for i := 0; i < len(kv); i += 2 {
		l[kv[i].(string)] = kv[i+1]
	}
	return l
}

type stock struct {
	ID       uuid.UUID
	Product  uuid.UUID
	Location uuid.UUID
	Qty      *string
	Unit     *string
	Deleted  bool
	Line     *uuid.UUID
}

func (e *env) items(t *testing.T, line uuid.UUID) []stock {
	t.Helper()
	rows, err := e.pool.Query(t.Context(), `SELECT id, product_id, location_id, quantity::text, unit, deleted_at IS NOT NULL, capture_line_id
		FROM stock_item WHERE capture_line_id = $1 ORDER BY quantity DESC, id`, line)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []stock
	for rows.Next() {
		var s stock
		if err := rows.Scan(&s.ID, &s.Product, &s.Location, &s.Qty, &s.Unit, &s.Deleted, &s.Line); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func live(ss []stock) []stock {
	return slices.DeleteFunc(slices.Clone(ss), func(s stock) bool { return s.Deleted })
}

func (e *env) lineRow(t *testing.T, id any) (state string, items []uuid.UUID, shop *uuid.UUID) {
	t.Helper()
	if err := e.pool.QueryRow(t.Context(), `SELECT state, stock_item_ids, shopping_item_id FROM capture_line WHERE id = $1`, id).Scan(&state, &items, &shop); err != nil {
		t.Fatal(err)
	}
	return state, items, shop
}

func (e *env) summary(t *testing.T, id uuid.UUID) (status string, sum map[string]any, undone bool) {
	t.Helper()
	var raw []byte
	if err := e.pool.QueryRow(t.Context(), `SELECT status, summary, undone_at IS NOT NULL FROM capture WHERE id = $1`, id).Scan(&status, &raw, &undone); err != nil {
		t.Fatal(err)
	}
	_ = json.Unmarshal(raw, &sum)
	return status, sum, undone
}

func TestCommitSplitEqual(t *testing.T) {
	e := newEnv(t)
	beef := line("raw", "LN GRND BEEF 2KG", "name", "Ground beef", "qty", "2", "unit", "kg",
		"locationId", e.loc["fridge"], "split", map[string]any{"parts": 4, "locationId": e.loc["freezer"]})
	id := e.capture(t, nil, beef)
	if st, sum, _ := e.summary(t, id); st != "review" || sum["lines"] != float64(1) {
		t.Fatalf("after create: %s %v", st, sum)
	}
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{beef["id"]}, "tickList": true})

	all := e.items(t, beef["id"].(uuid.UUID))
	parts := live(all)
	if len(all) != 5 || len(parts) != 4 {
		t.Fatalf("want the pack (finished) + 4 parts, got %+v", all)
	}
	for _, p := range parts {
		if *p.Qty != "0.5" || *p.Unit != "kg" || p.Location != e.loc["freezer"] {
			t.Fatalf("part: %+v", p)
		}
	}
	state, ids, _ := e.lineRow(t, beef["id"])
	if state != "added" || len(ids) != 4 || ids[0] != capture.PartID(beef["id"].(uuid.UUID), 1) {
		t.Fatalf("line: %s %v", state, ids)
	}
	if st, _, _ := e.summary(t, id); st != "committed" {
		t.Fatalf("status %s", st)
	}
	var withCapture int
	_ = e.pool.QueryRow(t.Context(), `SELECT count(*) FROM stock_event WHERE capture_id = $1`, id).Scan(&withCapture)
	if withCapture != 6 { // add + split on the pack, split on each part
		t.Fatalf("events with capture_id: %d", withCapture)
	}
}

func TestCommitSplitAmounts(t *testing.T) {
	e := newEnv(t)
	beef := line("raw", "GRND BEEF", "name", "Ground beef", "qty", "2", "unit", "kg",
		"split", map[string]any{"parts": 3, "amounts": []string{"0.8", "0.7", "0.5"}})
	id := e.capture(t, nil, beef)
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{beef["id"]}})
	parts := live(e.items(t, beef["id"].(uuid.UUID)))
	if len(parts) != 3 || *parts[0].Qty != "0.8" || *parts[1].Qty != "0.7" || *parts[2].Qty != "0.5" {
		t.Fatalf("parts: %+v", parts)
	}
	// Too much for the pack: that line goes in whole, the rest of the commit still lands.
	over := line("name", "Pork shoulder", "qty", "1", "unit", "kg", "split", map[string]any{"parts": 2, "amounts": []string{"0.8", "0.7"}})
	fine := line("name", "Eggs", "qty", "12", "unit", "ea")
	id2 := e.capture(t, nil, over, fine)
	e.ok(t, "capture.commit", map[string]any{"id": id2, "lines": []any{over["id"], fine["id"]}})
	if got := live(e.items(t, over["id"].(uuid.UUID))); len(got) != 1 || *got[0].Qty != "1" {
		t.Fatalf("over-split line: %+v", got)
	}
	if got := live(e.items(t, fine["id"].(uuid.UUID))); len(got) != 1 {
		t.Fatalf("other line: %+v", got)
	}
}

func TestLineUpdateNamingNotFoodMakesItFood(t *testing.T) {
	e := newEnv(t)
	l := line("raw", "CHKN BRST", "kind", "not_food", "state", "skipped")
	id := e.capture(t, nil, l)
	e.ok(t, "capture.line.update", map[string]any{"id": l["id"], "name": "Chicken breast", "state": "proposed"})
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{l["id"]}})
	if got := live(e.items(t, l["id"].(uuid.UUID))); len(got) != 1 {
		t.Fatalf("items: %+v", got)
	}
	// A replayed line.add under a new command id is a no-op, not a rejection.
	id3 := e.capture(t, nil, line("raw", "x", "name", "X"))
	add := map[string]any{"id": uuid.New(), "captureId": id3, "raw": "MISSED"}
	e.ok(t, "capture.line.add", add)
	e.ok(t, "capture.line.add", add)
}

func TestCommitTicksListAndLearnsBarcode(t *testing.T) {
	e := newEnv(t)
	milk := e.product(t, "Milk 2%")
	listItem := uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": listItem, "listId": e.list, "productId": milk, "text": "Milk 2%"})
	other := uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": other, "listId": e.list, "text": "Bread"})

	l := line("raw", "LACTANTIA 2% 2L", "productId", milk, "qty", "2", "unit", "l", "barcode", "068700115202")
	id := e.capture(t, map[string]any{"kind": "barcode"}, l)
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{l["id"]}, "tickList": true})

	_, ids, shop := e.lineRow(t, l["id"])
	if shop == nil || *shop != listItem {
		t.Fatalf("ticked %v, want %v", shop, listItem)
	}
	var checked bool
	var stockID *uuid.UUID
	_ = e.pool.QueryRow(t.Context(), `SELECT checked_at IS NOT NULL, stock_item_id FROM shopping_item WHERE id = $1`, listItem).Scan(&checked, &stockID)
	if !checked || stockID == nil || *stockID != ids[0] {
		t.Fatalf("list item: checked=%v stock=%v", checked, stockID)
	}
	_ = e.pool.QueryRow(t.Context(), `SELECT checked_at IS NOT NULL FROM shopping_item WHERE id = $1`, other).Scan(&checked)
	if checked {
		t.Fatal("unrelated item ticked")
	}
	var linked uuid.UUID
	if err := e.pool.QueryRow(t.Context(), `SELECT product_id FROM product_barcode WHERE household_id = $1 AND code = '00068700115202'`, e.hh).Scan(&linked); err != nil || linked != milk {
		t.Fatalf("barcode: %v %v", linked, err)
	}
}

func TestScanLinesAddedOneByOne(t *testing.T) {
	e := newEnv(t)
	first := line("raw", "0 68700 11520 2", "name", "Partly skimmed milk 2%", "qty", "2", "unit", "l",
		"matchSource", "barcode", "barcode", "00068700115202")
	id := e.capture(t, map[string]any{"kind": "barcode"}, first)
	next := line("captureId", id, "raw", "In-store label 212345", "name", "Deli ham", "barcode", "store-local:212345",
		"expiresOn", "2026-12-05", "expiryKind", "use_by")
	e.ok(t, "capture.line.add", next)
	// A code that is not a valid key is refused when the line is added, not at commit.
	if r := e.apply(t, cmd("capture.line.add", line("captureId", id, "raw", "x", "barcode", "4006381333932"))); r.Status == commands.StatusApplied {
		t.Fatal("bad barcode accepted")
	}
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{first["id"], next["id"]}})
	var n int
	if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM product_barcode b JOIN product p ON p.id = b.product_id
		WHERE b.household_id = $1 AND b.deleted_at IS NULL AND (b.code, p.name) IN (('00068700115202', 'Partly skimmed milk 2%'), ('store-local:212345', 'Deli ham'))`,
		e.hh).Scan(&n); err != nil || n != 2 {
		t.Fatalf("learned %d (%v)", n, err)
	}
	var on string
	if err := e.pool.QueryRow(t.Context(), `SELECT s.expires_on::text FROM stock_item s JOIN capture_line l ON s.id = l.stock_item_ids[1] WHERE l.id = $1`,
		next["id"]).Scan(&on); err != nil || on != "2026-12-05" {
		t.Fatalf("expiry %q (%v)", on, err)
	}
}

func TestCommitSkipsDeletedProduct(t *testing.T) {
	e := newEnv(t)
	gone := e.product(t, "Old yogurt")
	a := line("raw", "YOG", "productId", gone)
	b := line("raw", "bananas", "name", "Bananas", "qty", "1.1", "unit", "kg")
	id := e.capture(t, nil, a, b)
	e.ok(t, "catalog.product.delete", map[string]any{"id": gone})
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{a["id"], b["id"]}})

	if st, _, _ := e.lineRow(t, a["id"]); st != "proposed" {
		t.Fatalf("deleted product line: %s", st)
	}
	if got := live(e.items(t, b["id"].(uuid.UUID))); len(got) != 1 || *got[0].Qty != "1.1" {
		t.Fatalf("bananas: %+v", got)
	}
	_, sum, _ := e.summary(t, id)
	if g, _ := sum["gone"].([]any); len(g) != 1 || g[0] != a["id"].(uuid.UUID).String() {
		t.Fatalf("summary gone: %v", sum)
	}
}

func TestCommitRecordsPurchaseWithStoreAndDate(t *testing.T) {
	e := newEnv(t)
	store := uuid.New()
	e.ok(t, "catalog.store.create", map[string]any{"id": store, "name": "No Frills"})
	beans := e.product(t, "Black beans")
	l := line("raw", "PC BLK BEANS 540ML", "productId", beans, "qty", "540", "unit", "ml", "count", 2, "locationId", e.loc["pantry"])
	id := uuid.New()
	c := cmd("capture.create", map[string]any{"id": id, "kind": "text", "storeId": store, "lines": []any{l}})
	bought := time.Now().Add(-26 * time.Hour).Truncate(time.Second)
	c.ClientTime = bought
	if r := e.apply(t, c); r.Status != commands.StatusApplied {
		t.Fatalf("create: %+v %v", r, r.Problem)
	}
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{l["id"]}})

	got := live(e.items(t, l["id"].(uuid.UUID)))
	if len(got) != 1 || *got[0].Qty != "1080" || *got[0].Unit != "ml" || got[0].Location != e.loc["pantry"] {
		t.Fatalf("beans: %+v", got)
	}
	var times int
	var last time.Time
	if err := e.pool.QueryRow(t.Context(), `SELECT times_bought, last_bought_at FROM product_stat WHERE product_id = $1 AND store_id = $2`, beans, store).Scan(&times, &last); err != nil {
		t.Fatal(err)
	}
	if times != 1 || !last.Equal(bought) {
		t.Fatalf("stat: %d %v, want 1 %v", times, last, bought)
	}
}

func TestUndoKeepsItemsWithLaterEvents(t *testing.T) {
	e := newEnv(t)
	milk := e.product(t, "Milk")
	listItem := uuid.New()
	e.ok(t, "shopping.item.add", map[string]any{"id": listItem, "listId": e.list, "productId": milk, "text": "Milk"})
	a := line("productId", milk, "raw", "MILK", "qty", "2", "unit", "l")
	b := line("name", "Eggs", "raw", "EGGS", "qty", "12", "unit", "ea")
	id := e.capture(t, nil, a, b)
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{a["id"], b["id"]}, "tickList": true})

	eggs := live(e.items(t, b["id"].(uuid.UUID)))[0]
	e.ok(t, "inventory.stock.consume", map[string]any{"id": eggs.ID, "eventId": uuid.New(), "quantity": "2"})
	e.ok(t, "capture.undo", map[string]any{"id": id})

	if got := live(e.items(t, a["id"].(uuid.UUID))); len(got) != 0 {
		t.Fatalf("milk not removed: %+v", got)
	}
	if got := live(e.items(t, b["id"].(uuid.UUID))); len(got) != 1 || *got[0].Qty != "10" {
		t.Fatalf("used eggs must stay: %+v", got)
	}
	var checked bool
	_ = e.pool.QueryRow(t.Context(), `SELECT checked_at IS NOT NULL FROM shopping_item WHERE id = $1`, listItem).Scan(&checked)
	if checked {
		t.Fatal("list item still ticked")
	}
	// The milk's purchase is forgotten; the kept eggs were really bought.
	var left []uuid.UUID
	rows, _ := e.pool.Query(t.Context(), `SELECT capture_line_id FROM purchase WHERE household_id = $1`, e.hh)
	for rows.Next() {
		var l uuid.UUID
		_ = rows.Scan(&l)
		left = append(left, l)
	}
	if len(left) != 1 || left[0] != b["id"].(uuid.UUID) {
		t.Fatalf("purchases left: %v", left)
	}
	_, sum, undone := e.summary(t, id)
	if k, _ := sum["kept"].([]any); !undone || len(k) != 1 || k[0] != eggs.ID.String() {
		t.Fatalf("undo summary: %v undone=%v", sum, undone)
	}
	// Undo again (another device): no-op.
	e.ok(t, "capture.undo", map[string]any{"id": id})
	var undoEvents int
	_ = e.pool.QueryRow(t.Context(), `SELECT count(*) FROM stock_event WHERE capture_id = $1 AND reason = 'capture_undo'`, id).Scan(&undoEvents)
	if undoEvents != 1 {
		t.Fatalf("undo events: %d", undoEvents)
	}
}

func TestCommitIdempotentReplay(t *testing.T) {
	e := newEnv(t)
	l := line("name", "Cilantro", "raw", "cilantro")
	id := e.capture(t, nil, l)
	c := cmd("capture.commit", map[string]any{"id": id, "lines": []any{l["id"]}})
	if r := e.apply(t, c); r.Status != commands.StatusApplied {
		t.Fatalf("%+v", r)
	}
	if r := e.apply(t, c); r.Status != commands.StatusDuplicate {
		t.Fatalf("replay: %+v", r)
	}
	// Another device commits the same capture: nothing more is added.
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{l["id"]}})
	if got := e.items(t, l["id"].(uuid.UUID)); len(got) != 1 || *got[0].Qty != "1" || *got[0].Unit != "ea" {
		t.Fatalf("items: %+v", got)
	}
	var products int
	_ = e.pool.QueryRow(t.Context(), `SELECT count(*) FROM product WHERE household_id = $1 AND lower(name) = 'cilantro'`, e.hh).Scan(&products)
	if products != 1 {
		t.Fatalf("products: %d", products)
	}
	// Replaying the create under a new command id is fine too.
	e.ok(t, "capture.create", map[string]any{"id": id, "kind": "text", "lines": []any{l}})
}

func TestLineUpdateAndReceiptFlagOff(t *testing.T) {
	e := newEnv(t)
	l := line("raw", "SC CHIPS ??")
	id := e.capture(t, nil, l)
	if st, _, _ := e.lineRow(t, l["id"]); st != "needs_you" {
		t.Fatalf("unmatched line: %s", st)
	}
	chips := e.product(t, "Salt and vinegar chips")
	e.ok(t, "capture.line.update", map[string]any{"id": l["id"], "productId": chips})
	var src string
	var state string
	_ = e.pool.QueryRow(t.Context(), `SELECT match_source, state FROM capture_line WHERE id = $1`, l["id"]).Scan(&src, &state)
	if src != "user" || state != "proposed" {
		t.Fatalf("after pick: %s %s", src, state)
	}
	e.ok(t, "capture.line.add", map[string]any{"id": uuid.New(), "captureId": id, "raw": "BAG FEE"})
	_, sum, _ := e.summary(t, id)
	if sum["lines"] != float64(2) || sum["needs_you"] != float64(1) || sum["matched"] != float64(1) {
		t.Fatalf("summary: %v", sum)
	}
	e.ok(t, "capture.cancel", map[string]any{"id": id})
	if r := e.apply(t, cmd("capture.commit", map[string]any{"id": id, "lines": []any{l["id"]}})); r.Status != commands.StatusRejected || r.Problem.Code != commands.CodeGone {
		t.Fatalf("commit after cancel: %+v", r)
	}

	ref := strings.Repeat("a", 64)
	if _, err := e.pool.Exec(t.Context(), `INSERT INTO blob_owner (ref, household_id, size, content_type, width, height)
		VALUES ($1, $2, 1, 'image/jpeg', 1, 1)`, ref, e.hh); err != nil {
		t.Fatal(err)
	}
	rid := uuid.New()
	if err := settings.SetValue(t.Context(), e.set, capture.FlagReceipt, false, nil); err != nil {
		t.Fatal(err)
	}
	e.ok(t, "capture.create", map[string]any{"id": rid, "kind": "receipt", "blobRefs": []string{ref}})
	if st, _, _ := e.summary(t, rid); st != "needs_input" {
		t.Fatalf("receipt with the flag off: %s", st)
	}
}

// A typed "half a bottle of olive oil" starts half full; a level without one starts full.
func TestLevelLines(t *testing.T) {
	e := newEnv(t)
	half := line("raw", "half a bottle of olive oil", "name", "Olive oil", "amountKind", "level", "level", "half")
	some := line("raw", "some onions", "name", "Onions", "amountKind", "level")
	id := e.capture(t, nil, half, some)
	e.ok(t, "capture.line.update", map[string]any{"id": some["id"], "level": "most"})
	e.ok(t, "capture.line.update", map[string]any{"id": some["id"], "level": nil})
	if r := e.apply(t, cmd("capture.line.add", map[string]any{"id": uuid.New(), "captureId": id, "raw": "x", "level": "lots"})); r.Status != commands.StatusRejected {
		t.Fatalf("bad level: %+v", r)
	}
	e.ok(t, "capture.commit", map[string]any{"id": id, "lines": []any{half["id"], some["id"]}})
	level := func(l map[string]any) string {
		var v string
		if err := e.pool.QueryRow(t.Context(), `SELECT level FROM stock_item WHERE capture_line_id = $1`, l["id"]).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	if level(half) != "half" || level(some) != "full" {
		t.Fatalf("levels %s %s", level(half), level(some))
	}
}

// Delete removes captures that added nothing; a committed one stays until it is undone.
func TestDelete(t *testing.T) {
	e := newEnv(t)
	milk := e.product(t, "Milk")
	l := line("raw", "milk", "productId", milk)
	pending := e.capture(t, nil, line("raw", "bread"))
	e.ok(t, "capture.delete", map[string]any{"id": pending})
	e.ok(t, "capture.delete", map[string]any{"id": pending}) // replay is a no-op
	var gone, linesLeft int
	_ = e.pool.QueryRow(t.Context(), `SELECT count(*) FROM capture WHERE id = $1 AND deleted_at IS NOT NULL`, pending).Scan(&gone)
	_ = e.pool.QueryRow(t.Context(), `SELECT count(*) FROM capture_line WHERE capture_id = $1 AND deleted_at IS NULL`, pending).Scan(&linesLeft)
	if gone != 1 || linesLeft != 0 {
		t.Fatalf("pending delete: gone=%d lines=%d", gone, linesLeft)
	}

	done := e.capture(t, nil, l)
	e.ok(t, "capture.commit", map[string]any{"id": done, "lines": []any{l["id"]}})
	if r := e.apply(t, cmd("capture.delete", map[string]any{"id": done})); r.Status != commands.StatusRejected || r.Problem.Code != commands.CodeInvalid {
		t.Fatalf("delete committed: %+v", r)
	}
	e.ok(t, "capture.undo", map[string]any{"id": done})
	e.ok(t, "capture.delete", map[string]any{"id": done})
}
