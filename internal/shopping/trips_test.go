package shopping_test

import (
	"context"
	"math"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/shopping"
)

func TestWalkingRanks(t *testing.T) {
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	tests := []struct {
		name string
		cats []*uuid.UUID
		want map[uuid.UUID]float64
	}{
		{"empty", nil, nil},
		{"one tick", []*uuid.UUID{&a}, nil},
		{"one category", []*uuid.UUID{&a, &a, nil}, nil},
		{"two in order", []*uuid.UUID{&a, &b}, map[uuid.UUID]float64{a: 0, b: 1}},
		// a at 0 and 0.5 (median 0.25), b at 0.25, c at 1; uncategorised keeps its slot.
		{"median and gaps", []*uuid.UUID{&a, &b, &a, nil, &c}, map[uuid.UUID]float64{a: 0.25, b: 0.25, c: 1}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := shopping.WalkingRanks(tc.cats)
			if len(got) != len(tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
			for k, v := range tc.want {
				if math.Abs(got[k]-v) > 1e-9 {
					t.Fatalf("got %v, want %v", got, tc.want)
				}
			}
		})
	}
}

func (e *env) categories(t *testing.T, n int) []uuid.UUID {
	t.Helper()
	rows, err := e.pool.Query(t.Context(), `SELECT id FROM category WHERE household_id IS NULL AND deleted_at IS NULL ORDER BY sort, id LIMIT $1`, n)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var ids []uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		_ = rows.Scan(&id)
		ids = append(ids, id)
	}
	if len(ids) < n {
		t.Fatalf("need %d categories, have %d", n, len(ids))
	}
	return ids
}

type trip struct {
	store    *uuid.UUID
	finished *time.Time
}

func (e *env) trip(t *testing.T, id uuid.UUID) trip {
	t.Helper()
	var tr trip
	if err := e.pool.QueryRow(t.Context(), `SELECT store_id, finished_at FROM shopping_trip WHERE id = $1`, id).Scan(&tr.store, &tr.finished); err != nil {
		t.Fatal(err)
	}
	return tr
}

func (e *env) positions(t *testing.T, store uuid.UUID) map[uuid.UUID]float64 {
	t.Helper()
	rows, err := e.pool.Query(t.Context(), `SELECT category_id, position FROM store_category_order WHERE store_id = $1 AND deleted_at IS NULL`, store)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[uuid.UUID]float64{}
	for rows.Next() {
		var c uuid.UUID
		var p float64
		_ = rows.Scan(&c, &p)
		out[c] = p
	}
	return out
}

func TestOneOpenTripPerUser(t *testing.T) {
	e := newEnv(t)
	store := e.store(t, "No Frills")
	first, second := uuid.New(), uuid.New()
	e.mustDo(t, "shopping.trip.start", map[string]any{"id": first, "listId": e.list, "storeId": store})
	e.mustDo(t, "shopping.trip.start", map[string]any{"id": first, "listId": e.list, "storeId": store}) // replay
	if e.trip(t, first).finished != nil {
		t.Fatal("a replayed start finished its own trip")
	}
	e.mustDo(t, "shopping.trip.start", map[string]any{"id": second, "listId": e.list})
	if e.trip(t, first).finished == nil {
		t.Fatal("starting a trip left the other one open")
	}
	if e.trip(t, second).finished != nil {
		t.Fatal("the new trip is finished")
	}
	e.mustDo(t, "shopping.trip.set_store", map[string]any{"id": second, "storeId": store})
	if s := e.trip(t, second).store; s == nil || *s != store {
		t.Fatalf("store = %v", s)
	}
	e.mustDo(t, "shopping.trip.finish", map[string]any{"id": second})
	e.mustDo(t, "shopping.trip.finish", map[string]any{"id": second}) // idempotent
	other := e.store(t, "Costco")
	e.mustDo(t, "shopping.trip.set_store", map[string]any{"id": second, "storeId": other}) // finished: no-op
	if s := e.trip(t, second).store; s == nil || *s != store {
		t.Fatalf("a finished trip moved to %v", s)
	}
	if r := e.do(t, "shopping.trip.set_store", map[string]any{"id": second, "storeId": uuid.New()}); r.Status != commands.StatusRejected {
		t.Fatalf("unknown store: %+v", r)
	}
}

func TestTripCheckUsesTripStoreAndLearnsOrder(t *testing.T) {
	e := newEnv(t)
	store := e.store(t, "No Frills")
	cats := e.categories(t, 3)
	shop := func(order ...int) {
		t.Helper()
		trip := uuid.New()
		e.mustDo(t, "shopping.trip.start", map[string]any{"id": trip, "listId": e.list, "storeId": store})
		for _, c := range order {
			id := e.addItem(t, map[string]any{"text": "thing " + uuid.NewString()[:8], "categoryId": cats[c]})
			e.mustDo(t, "shopping.item.check", map[string]any{"id": id, "tripId": trip})
			var tripID *uuid.UUID
			if err := e.pool.QueryRow(t.Context(), `SELECT trip_id FROM shopping_item WHERE id = $1`, id).Scan(&tripID); err != nil || tripID == nil || *tripID != trip {
				t.Fatalf("trip_id = %v (%v)", tripID, err)
			}
			time.Sleep(2 * time.Millisecond) // distinct checked_at
		}
		e.mustDo(t, "shopping.trip.finish", map[string]any{"id": trip})
	}
	shop(2, 0, 1)
	got := e.positions(t, store)
	if got[cats[2]] != 0 || got[cats[0]] != 0.5 || got[cats[1]] != 1 {
		t.Fatalf("first trip positions = %v", got)
	}
	var n int
	if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM purchase WHERE store_id = $1`, store).Scan(&n); err != nil || n != 3 {
		t.Fatalf("purchases at the trip's store = %d (%v)", n, err)
	}
	shop(0, 2) // EMA: 0.7*old + 0.3*new
	got = e.positions(t, store)
	want := map[uuid.UUID]float64{cats[0]: 0.5 * 0.7, cats[2]: 0.3, cats[1]: 1}
	for k, v := range want {
		if math.Abs(got[k]-v) > 1e-6 {
			t.Fatalf("second trip positions = %v, want %v", got, want)
		}
	}
	if r := e.do(t, "shopping.item.check", map[string]any{"id": e.addItem(t, map[string]any{"text": "x"}), "tripId": uuid.New()}); r.Status != commands.StatusRejected {
		t.Fatalf("unknown trip: %+v", r)
	}
}

func TestFinishIdleTrips(t *testing.T) {
	e := newEnv(t)
	idle, busy := uuid.New(), uuid.New()
	e.mustDo(t, "shopping.trip.start", map[string]any{"id": idle})
	// Another user's trip, with a recent tick.
	other := *e
	other.ctx = withUser(e, uuid.New())
	other.mustDo(t, "shopping.trip.start", map[string]any{"id": busy})
	item := other.addItem(t, map[string]any{"text": "milk"})
	other.mustDo(t, "shopping.item.check", map[string]any{"id": item, "tripId": busy})
	start := time.Now().Add(-5 * time.Hour)
	if _, err := e.pool.Exec(t.Context(), `UPDATE shopping_trip SET started_at = $1`, start); err != nil {
		t.Fatal(err)
	}
	n, err := shopping.FinishIdleTrips(t.Context(), e.pool, time.Now())
	if err != nil || n != 1 {
		t.Fatalf("finished %d (%v)", n, err)
	}
	if f := e.trip(t, idle).finished; f == nil || f.Sub(start).Abs() > time.Second {
		t.Fatalf("idle trip finished at %v, want its last activity %v", f, start)
	}
	if e.trip(t, busy).finished != nil {
		t.Fatal("a trip with a recent tick was finished")
	}
	if n, _ := shopping.FinishIdleTrips(t.Context(), e.pool, time.Now().Add(4*time.Hour)); n != 1 {
		t.Fatalf("later run finished %d", n)
	}
}

func TestExpiryPickedWhileShoppingIsPutAway(t *testing.T) {
	e := newEnv(t)
	id := e.addItem(t, map[string]any{"text": "yogurt"})
	e.mustDo(t, "shopping.item.update", map[string]any{"id": id, "expiresOn": "2027-01-15"})
	if r := e.do(t, "shopping.item.update", map[string]any{"id": id, "expiresOn": "soon"}); r.Status != commands.StatusRejected {
		t.Fatalf("bad date: %+v", r)
	}
	// Ticked, then put back: the date picked in the store goes with it.
	e.mustDo(t, "shopping.item.check", map[string]any{"id": id})
	e.mustDo(t, "shopping.item.uncheck", map[string]any{"id": id})
	var kept *string
	if err := e.pool.QueryRow(t.Context(), `SELECT expires_on::text FROM shopping_item WHERE id = $1`, id).Scan(&kept); err != nil || kept != nil {
		t.Fatalf("expiry after uncheck = %v (%v)", kept, err)
	}
	e.mustDo(t, "shopping.item.update", map[string]any{"id": id, "expiresOn": "2027-01-15"})
	stock := uuid.New()
	e.mustDo(t, "shopping.item.check", map[string]any{"id": id, "inventory": map[string]any{"stockItemId": stock}})
	var on, kind string
	if err := e.pool.QueryRow(t.Context(), `SELECT expires_on::text, expiry_kind FROM stock_item WHERE id = $1`, stock).Scan(&on, &kind); err != nil {
		t.Fatal(err)
	}
	if on != "2027-01-15" || kind != "best_before" {
		t.Fatalf("stock expiry = %s %s", on, kind)
	}
}

func withUser(e *env, user uuid.UUID) context.Context {
	return identity.WithPrincipal(e.ctx, &identity.Principal{UserID: user, Status: identity.StatusActive, HouseholdID: e.hh})
}
