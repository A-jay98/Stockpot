package commands_test

import (
	"context"
	"errors"
	"os"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

type doEnv struct {
	t    *testing.T
	pool *pgxpool.Pool
	svc  *commands.Service
	user uuid.UUID
	hh   uuid.UUID
	ctx  context.Context
}

type rename struct {
	Name string `json:"name"`
}

func newDoEnv(t *testing.T) *doEnv {
	t.Helper()
	e := &doEnv{t: t, pool: testdb.New(t), user: uuid.New()}
	e.exec(`INSERT INTO app_user (id, display_name, status, system_role) VALUES ($1, 'Sam', 'active', 'user')`, e.user)
	e.hh = e.household()
	e.ctx = e.in(e.hh)
	reg := commands.NewRegistry()
	commands.Register(reg, "test.rename", func(ctx context.Context, tx pgx.Tx, p rename) error {
		if p.Name == "bad" {
			return commands.Invalid("bad name")
		}
		hh, err := identity.HouseholdID(ctx)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE household SET name = $2 WHERE id = $1`, hh, p.Name)
		return err
	})
	e.svc = commands.NewService(e.pool, reg)
	return e
}

func (e *doEnv) exec(sql string, args ...any) {
	e.t.Helper()
	if _, err := e.pool.Exec(context.Background(), sql, args...); err != nil {
		e.t.Fatal(err)
	}
}

func (e *doEnv) household() uuid.UUID {
	id := uuid.New()
	e.exec(`INSERT INTO household (id, name) VALUES ($1, 'Home')`, id)
	return id
}

func (e *doEnv) in(hh uuid.UUID) context.Context {
	return identity.WithPrincipal(e.t.Context(), &identity.Principal{UserID: e.user, Status: identity.StatusActive, HouseholdID: hh})
}

func (e *doEnv) name() string {
	e.t.Helper()
	var n string
	if err := e.pool.QueryRow(context.Background(), `SELECT name FROM household WHERE id = $1`, e.hh).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

// renameTo runs commands for each name and answers with the count of calls.
func (e *doEnv) renameTo(calls *int, names ...string) func(context.Context, pgx.Tx) (any, error) {
	return func(ctx context.Context, tx pgx.Tx) (any, error) {
		*calls++
		for _, n := range names {
			if err := e.svc.Run(ctx, tx, "test.rename", rename{n}); err != nil {
				return nil, err
			}
		}
		return map[string]int{"call": *calls}, nil
	}
}

func TestDoSavesAndReplays(t *testing.T) {
	e := newDoEnv(t)
	calls := 0
	a := commands.Action{ID: uuid.New(), Type: "api.test.add", Request: "h1", Audit: map[string]string{"text": "milk"}}
	first, err := e.svc.Do(e.ctx, a, e.renameTo(&calls, "One", "Two"))
	if err != nil || first.Status != commands.StatusApplied || string(first.Value) != `{"call":1}` {
		t.Fatalf("first = %+v, %v", first, err)
	}
	again, err := e.svc.Do(e.ctx, a, e.renameTo(&calls, "Three"))
	if err != nil || again.Status != commands.StatusDuplicate || calls != 1 {
		t.Fatalf("replay = %+v, %v, %d calls", again, err, calls)
	}
	if string(again.Value) != `{"call":1}` && string(again.Value) != `{"call": 1}` {
		t.Errorf("replayed value = %s", again.Value)
	}
	if got := e.name(); got != "Two" {
		t.Errorf("name = %q", got)
	}

	// One audit event for the action, none for the commands inside it.
	var events int
	var action, after string
	if err := e.pool.QueryRow(t.Context(), `SELECT count(*), min(action), min(after::text) FROM audit_event`).Scan(&events, &action, &after); err != nil {
		t.Fatal(err)
	}
	if events != 1 || action != "api.test.add" || after != `{"text": "milk"}` {
		t.Errorf("audit: %d events, %s %s", events, action, after)
	}
}

func TestDoRefusesAReusedID(t *testing.T) {
	e := newDoEnv(t)
	calls := 0
	a := commands.Action{ID: uuid.New(), Type: "api.test.add", Request: "h1"}
	if _, err := e.svc.Do(e.ctx, a, e.renameTo(&calls, "One")); err != nil {
		t.Fatal(err)
	}
	other, typ := a, a
	other.Request = "h2"
	typ.Type = "api.test.other"
	for name, c := range map[string]struct {
		ctx context.Context
		a   commands.Action
	}{
		"other request":   {e.ctx, other},
		"other type":      {e.ctx, typ},
		"other household": {e.in(e.household()), a},
	} {
		if _, err := e.svc.Do(c.ctx, c.a, e.renameTo(&calls, "Two")); !errors.Is(err, commands.ErrReused) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	if calls != 1 || e.name() != "One" {
		t.Errorf("calls = %d, name = %q", calls, e.name())
	}
}

func TestDoRejectionIsAtomicAndReplayed(t *testing.T) {
	e := newDoEnv(t)
	calls := 0
	a := commands.Action{ID: uuid.New(), Type: "api.test.add", Request: "h1"}
	for i, names := range [][]string{{"One", "bad"}, {"Fine"}} { // the second is a replay
		r, err := e.svc.Do(e.ctx, a, e.renameTo(&calls, names...))
		if err != nil || r.Status != commands.StatusRejected || r.Problem == nil || r.Problem.Code != commands.CodeInvalid {
			t.Fatalf("try %d = %+v, %v", i, r, err)
		}
	}
	if calls != 1 || e.name() != "Home" {
		t.Errorf("calls = %d, name = %q", calls, e.name())
	}
	a.Request = "h2"
	if _, err := e.svc.Do(e.ctx, a, e.renameTo(&calls, "Two")); !errors.Is(err, commands.ErrReused) {
		t.Errorf("other request after a rejection: err = %v", err)
	}
}

func TestDoRetriesAfterAnUnexpectedError(t *testing.T) {
	e := newDoEnv(t)
	boom := errors.New("boom")
	a := commands.Action{ID: uuid.New(), Type: "api.test.add", Request: "h1"}
	if _, err := e.svc.Do(e.ctx, a, func(context.Context, pgx.Tx) (any, error) { return nil, boom }); !errors.Is(err, boom) {
		t.Fatalf("err = %v", err)
	}
	calls := 0
	if r, err := e.svc.Do(e.ctx, a, e.renameTo(&calls, "One")); err != nil || r.Status != commands.StatusApplied {
		t.Fatalf("retry = %+v, %v", r, err)
	}
}

func TestDoTwiceAtOnce(t *testing.T) {
	e := newDoEnv(t)
	a := commands.Action{ID: uuid.New(), Type: "api.test.add", Request: "h1"}
	calls := 0 // the household lock serializes access to it
	var wg sync.WaitGroup
	got := make([]commands.Result, 2)
	for i := range got {
		wg.Go(func() {
			var err error
			if got[i], err = e.svc.Do(e.ctx, a, e.renameTo(&calls, "One")); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if calls != 1 || got[0].Status == got[1].Status {
		t.Errorf("calls = %d, results = %+v", calls, got)
	}
}
