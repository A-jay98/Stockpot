package alerts

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

type env struct {
	pool  *pgxpool.Pool
	store *settings.Store
	svc   *Service
	now   time.Time
}

func (e *env) setNow(s string) {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	e.now = t
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testdb.New(t)
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	e := &env{pool: pool, store: store}
	e.setNow("2026-11-27T13:00:00Z") // 08:00 in Toronto (EST)
	e.svc = NewService(Deps{Pool: pool, Settings: store, Now: func() time.Time { return e.now }})
	return e
}

func (e *env) exec(t *testing.T, q string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(t.Context(), q, args...); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
}

func (e *env) user(t *testing.T, name string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	e.exec(t, `INSERT INTO app_user (id, display_name, status) VALUES ($1, $2, 'active')`, id, name)
	return id
}

func (e *env) household(t *testing.T, name string, users ...uuid.UUID) uuid.UUID {
	t.Helper()
	id := uuid.New()
	e.exec(t, `INSERT INTO household (id, name) VALUES ($1, $2)`, id, name)
	for _, u := range users {
		e.exec(t, `INSERT INTO membership (user_id, household_id, role) VALUES ($1, $2, 'member')`, u, id)
	}
	return id
}

// item adds a stock item in the household's fridge. expires may be "".
func (e *env) item(t *testing.T, hh uuid.UUID, name, expires string, low bool) uuid.UUID {
	t.Helper()
	product := uuid.New()
	e.exec(t, `INSERT INTO product (id, household_id, name) VALUES ($1, $2, $3)`, product, hh, name)
	id := uuid.New()
	var exp any
	if expires != "" {
		exp = expires
	}
	e.exec(t, `INSERT INTO stock_item (id, household_id, product_id, location_id, quantity, unit, expires_on, low)
		VALUES ($1, $2, $3, (SELECT id FROM location WHERE household_id = $2 AND kind = 'fridge'), 1, 'pc', $4::date, $5)`,
		id, hh, product, exp, low)
	return id
}

func (e *env) notifications(t *testing.T, user uuid.UUID) []Notification {
	t.Helper()
	items, _, err := e.svc.List(t.Context(), user, ListParams{Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	return items
}

func TestDigestSelectsByDateBoundaries(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	other := e.household(t, "Other", e.user(t, "Sam"))

	// Today is 2026-11-27, lead days 2.
	e.item(t, hh, "Old milk", "2026-11-26", false)
	e.item(t, hh, "Today yogurt", "2026-11-27", false)
	e.item(t, hh, "Edge cheese", "2026-11-29", false)
	e.item(t, hh, "Beyond ham", "2026-11-30", false)
	e.item(t, hh, "Low eggs", "", true)
	e.item(t, hh, "No date", "", false)
	gone := e.item(t, hh, "Deleted butter", "2026-11-27", false)
	e.exec(t, `UPDATE stock_item SET deleted_at = now() WHERE id = $1`, gone)
	empty := e.item(t, hh, "Finished jam", "2026-11-27", false)
	e.exec(t, `UPDATE stock_item SET quantity = 0 WHERE id = $1`, empty)
	e.item(t, other, "Other household", "2026-11-27", false)

	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
	ns := e.notifications(t, u)
	if len(ns) != 1 {
		t.Fatalf("notifications = %d", len(ns))
	}
	n := ns[0]
	if n.Kind != KindExpiryDigest || n.HouseholdID != hh || n.Title != "1 expired · 2 expiring soon · 1 running low" {
		t.Fatalf("%+v", n)
	}
	var p Digest
	if err := json.Unmarshal(n.Payload, &p); err != nil {
		t.Fatal(err)
	}
	if len(p.Expired) != 1 || p.Expired[0].Name != "Old milk" || len(p.Expiring) != 2 || p.Expiring[1].Name != "Edge cheese" || len(p.Low) != 1 {
		t.Fatalf("payload %+v", p)
	}
	if strings.Contains(n.Body, "Beyond") || strings.Contains(n.Body, "Other household") || strings.Contains(n.Body, "Deleted") || strings.Contains(n.Body, "Finished") {
		t.Fatalf("body %q", n.Body)
	}
}

func TestLeadDaysPreferenceOverridesDefault(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	e.item(t, hh, "Far cheese", "2026-12-04", false) // +7 days
	if err := e.svc.SetPrefs(t.Context(), u, PrefsUpdate{LeadDays: ptr(7)}); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
	if ns := e.notifications(t, u); len(ns) != 1 || !strings.Contains(ns[0].Body, "Far cheese") {
		t.Fatalf("%+v", ns)
	}
}

func TestDigestOncePerUserPerDay(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	e.item(t, hh, "Milk", "2026-11-27", false)
	run := func(now string) {
		t.Helper()
		e.setNow(now)
		if err := e.svc.Run(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	run("2026-11-27T12:59:00Z") // 07:59: not yet
	if n := len(e.notifications(t, u)); n != 0 {
		t.Fatalf("early digest: %d", n)
	}
	run("2026-11-27T13:00:00Z")
	run("2026-11-27T13:15:00Z") // later runs the same day add nothing
	run("2026-11-27T14:00:00Z")
	if n := len(e.notifications(t, u)); n != 1 {
		t.Fatalf("same day: %d", n)
	}
	run("2026-11-28T13:00:00Z") // next day, milk is now expired
	ns := e.notifications(t, u)
	if len(ns) != 2 || !strings.Contains(ns[0].Body, "Expired") {
		t.Fatalf("next day: %+v", ns)
	}
}

func TestEmptyDigestIsEvaluatedOnce(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
	e.item(t, hh, "Milk", "2026-11-27", false) // appears after the day's evaluation
	e.setNow("2026-11-27T13:30:00Z")
	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := len(e.notifications(t, u)); n != 0 {
		t.Fatalf("an empty day produced a late digest: %d", n)
	}
}

func TestDigestNotCreatedFarPastItsTime(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	e.item(t, hh, "Milk", "2026-11-27", false)
	e.setNow("2026-11-27T23:00:00Z") // 18:00, ten hours late
	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := len(e.notifications(t, u)); n != 0 {
		t.Fatalf("stale digest: %d", n)
	}
}

func TestOneDigestPerHousehold(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	a, b := e.household(t, "Home", u), e.household(t, "Cabin", u)
	e.item(t, a, "Milk", "2026-11-27", false)
	e.item(t, b, "Beans", "2026-11-27", false)
	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := len(e.notifications(t, u)); n != 2 {
		t.Fatalf("notifications = %d", n)
	}
}

func TestDigestDisabledByFlagInWorker(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	e.item(t, hh, "Milk", "2026-11-27", false)
	if err := settings.SetValue(t.Context(), e.store, FlagEnabled, false, nil); err != nil {
		t.Fatal(err)
	}
	w := &Worker{svc: e.svc}
	if err := w.Work(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	if n := len(e.notifications(t, u)); n != 0 {
		t.Fatalf("flag off still created %d", n)
	}
}

func TestInboxReadAndPagination(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	other := e.user(t, "Sam")
	hh := e.household(t, "Home", u, other)
	for i, ts := range []string{"2026-11-25T13:00:00Z", "2026-11-26T13:00:00Z", "2026-11-27T13:00:00Z"} {
		e.exec(t, `INSERT INTO notification (user_id, household_id, kind, title, body, dedupe_key, created_at) VALUES ($1, $2, 'expiry_digest', $3, 'b', $3, $4)`, u, hh, "t"+string(rune('0'+i)), ts)
	}
	e.exec(t, `INSERT INTO notification (user_id, household_id, kind, title, body, dedupe_key) VALUES ($1, $2, 'expiry_digest', 'other', 'b', 'k')`, other, hh)

	page, unread, err := e.svc.List(t.Context(), u, ListParams{Limit: 2})
	if err != nil || unread != 3 || len(page) != 2 || page[0].Title != "t2" {
		t.Fatalf("%+v %d %v", page, unread, err)
	}
	older, _, _ := e.svc.List(t.Context(), u, ListParams{Limit: 2, Before: &page[1].CreatedAt})
	if len(older) != 1 || older[0].Title != "t0" {
		t.Fatalf("older %+v", older)
	}
	if err := e.svc.MarkRead(t.Context(), u, []uuid.UUID{page[0].ID}); err != nil {
		t.Fatal(err)
	}
	if _, unread, _ := e.svc.List(t.Context(), u, ListParams{}); unread != 2 {
		t.Fatalf("unread after one = %d", unread)
	}
	// Someone else's id is ignored; empty ids marks everything of mine.
	if err := e.svc.MarkRead(t.Context(), other, []uuid.UUID{page[1].ID}); err != nil {
		t.Fatal(err)
	}
	if _, unread, _ := e.svc.List(t.Context(), u, ListParams{}); unread != 2 {
		t.Fatalf("foreign mark changed my unread: %d", unread)
	}
	if err := e.svc.MarkRead(t.Context(), u, nil); err != nil {
		t.Fatal(err)
	}
	unreadOnly, unread, _ := e.svc.List(t.Context(), u, ListParams{UnreadOnly: true})
	if unread != 0 || len(unreadOnly) != 0 {
		t.Fatalf("after mark all: %d %d", unread, len(unreadOnly))
	}
	if _, o, _ := e.svc.List(t.Context(), other, ListParams{}); o != 1 {
		t.Fatalf("other's unread = %d", o)
	}
}

func ptr[T any](v T) *T { return &v }

func TestPreferencesValidateAndMerge(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	def, err := e.svc.GetPrefs(t.Context(), u)
	if err != nil || def.DigestTime != "08:00" || def.LeadDays != 2 {
		t.Fatalf("defaults %+v %v", def, err)
	}
	for _, bad := range []PrefsUpdate{
		{DigestTime: ptr("8:00")},
		{LeadDays: ptr(31)},
		{LeadDays: ptr(-1)},
		{DigestTime: ptr("25:00")},
	} {
		if err := e.svc.SetPrefs(t.Context(), u, bad); err == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
	if err := e.svc.SetPrefs(t.Context(), u, PrefsUpdate{DigestTime: ptr("06:45")}); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.SetPrefs(t.Context(), u, PrefsUpdate{LeadDays: ptr(4)}); err != nil { // keeps the digest time
		t.Fatal(err)
	}
	got, _ := e.svc.GetPrefs(t.Context(), u)
	if got.DigestTime != "06:45" || got.LeadDays != 4 {
		t.Fatalf("got %+v", got)
	}
	// Fields never set keep following the system default.
	if err := settings.SetValue(t.Context(), e.store, SettingLeadDays, 5, nil); err != nil {
		t.Fatal(err)
	}
	other := e.user(t, "Sam")
	if err := e.svc.SetPrefs(t.Context(), other, PrefsUpdate{DigestTime: ptr("09:00")}); err != nil {
		t.Fatal(err)
	}
	if got, _ := e.svc.GetPrefs(t.Context(), other); got.LeadDays != 5 || got.DigestTime != "09:00" {
		t.Fatalf("default change not followed: %+v", got)
	}
}

func TestDisabledUserGetsNothing(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	e.item(t, hh, "Milk", "2026-11-27", false)
	e.exec(t, `UPDATE app_user SET status = 'disabled' WHERE id = $1`, u)
	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := len(e.notifications(t, u)); n != 0 {
		t.Fatalf("notifications = %d", n)
	}
}

func TestRunningLowOncePerEpisodeAndNotWhileListed(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	eggs := e.item(t, hh, "Eggs", "", true)
	rice := e.item(t, hh, "Rice", "", true)
	list := uuid.New()
	e.exec(t, `INSERT INTO shopping_list (id, household_id, name) VALUES ($1, $2, 'List')`, list, hh)
	e.exec(t, `INSERT INTO shopping_item (id, household_id, list_id, product_id, text)
		SELECT gen_random_uuid(), $1, $2, product_id, 'Rice' FROM stock_item WHERE id = $3`, hh, list, rice)

	day := func(d string) []string {
		t.Helper()
		before := len(e.notifications(t, u))
		e.setNow(d + "T13:00:00Z")
		if err := e.svc.Run(t.Context()); err != nil {
			t.Fatal(err)
		}
		ns := e.notifications(t, u)
		if len(ns) == before {
			return nil
		}
		var p Digest
		if err := json.Unmarshal(ns[0].Payload, &p); err != nil {
			t.Fatal(err)
		}
		var low []string
		for _, it := range p.Low {
			low = append(low, it.Name)
		}
		return low
	}
	// Day 1: eggs alert; rice is on the list, so it doesn't.
	if got := day("2026-11-27"); len(got) != 1 || got[0] != "Eggs" {
		t.Fatalf("day 1: %v", got)
	}
	// Day 2: still low, nothing new. Rice left the list, but it was dealt with.
	e.exec(t, `UPDATE shopping_item SET deleted_at = now() WHERE list_id = $1`, list)
	if got := day("2026-11-28"); len(got) != 0 {
		t.Fatalf("day 2: %v", got)
	}
	// Eggs restocked, then low again: a new episode alerts once more.
	e.exec(t, `UPDATE stock_item SET low = false WHERE id = $1`, eggs)
	if got := day("2026-11-29"); len(got) != 0 {
		t.Fatalf("day 3: %v", got)
	}
	e.exec(t, `UPDATE stock_item SET low = true WHERE id = $1`, eggs)
	if got := day("2026-11-30"); len(got) != 1 || got[0] != "Eggs" {
		t.Fatalf("day 4: %v", got)
	}
}

func TestRunningLowCanBeTurnedOff(t *testing.T) {
	e := newEnv(t)
	u := e.user(t, "Kim")
	hh := e.household(t, "Home", u)
	e.item(t, hh, "Eggs", "", true)
	if err := e.svc.SetPrefs(t.Context(), u, PrefsUpdate{LowAlerts: ptr(false)}); err != nil {
		t.Fatal(err)
	}
	if p, _ := e.svc.GetPrefs(t.Context(), u); p.LowAlerts {
		t.Fatal("pref not saved")
	}
	e.setNow("2026-11-27T13:00:00Z")
	if err := e.svc.Run(t.Context()); err != nil {
		t.Fatal(err)
	}
	if ns := e.notifications(t, u); len(ns) != 0 {
		t.Fatalf("low digest sent while off: %+v", ns)
	}
}
