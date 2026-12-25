package backup

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

type env struct {
	pool    *pgxpool.Pool
	store   *settings.Store
	svc     *Service
	blobDir string
	spool   string
}

func connURL(p *pgxpool.Pool, db string) string {
	c := p.Config().ConnConfig
	u := url.URL{Scheme: "postgres", User: url.User(c.User), Host: fmt.Sprintf("%s:%d", c.Host, c.Port), Path: "/" + db, RawQuery: "sslmode=disable"}
	return u.String()
}

// newEnv returns a service with a spool like the module's.
func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testdb.New(t)
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	var dbname string
	if err := pool.QueryRow(t.Context(), "SELECT current_database()").Scan(&dbname); err != nil {
		t.Fatal(err)
	}
	e := &env{pool: pool, store: store, blobDir: t.TempDir(), spool: t.TempDir()}
	for _, d := range []string{"incoming", "ready", "status/runs"} {
		if err := os.MkdirAll(filepath.Join(e.spool, d), 0o770); err != nil {
			t.Fatal(err)
		}
	}
	e.svc = NewService(Deps{
		Pool: pool, Settings: store, BlobDir: e.blobDir, DatabaseURL: connURL(pool, dbname), SpoolDir: e.spool,
		SchemaVersion: func(context.Context) (int64, error) { return 4, nil },
	})
	return e
}

// seed adds rows and blobs; returns the blob hashes.
func (e *env) seed(t *testing.T, rows, blobs int) map[string]bool {
	t.Helper()
	ctx := t.Context()
	if _, err := e.pool.Exec(ctx, `CREATE TABLE demo (id int PRIMARY KEY, v text NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < rows; i++ {
		b := make([]byte, 64)
		_, _ = rand.Read(b)
		if _, err := e.pool.Exec(ctx, `INSERT INTO demo VALUES ($1, $2)`, i, hex.EncodeToString(b)); err != nil {
			t.Fatal(err)
		}
	}
	hashes := map[string]bool{}
	for i := 0; i < blobs; i++ {
		b := make([]byte, 1000+i*500)
		_, _ = rand.Read(b)
		sum := sha256.Sum256(b)
		h := hex.EncodeToString(sum[:])
		p := filepath.Join(e.blobDir, h[:2], h[2:4], h)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, b, 0o600); err != nil {
			t.Fatal(err)
		}
		hashes[h] = true
	}
	// An in-flight upload must not be archived.
	for _, stray := range []string{".upload-123", "notes.txt", "ab/stray"} {
		p := filepath.Join(e.blobDir, stray)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("not a blob"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return hashes
}

func (e *env) lastRun(t *testing.T) Run {
	t.Helper()
	rs, err := recentRuns(t.Context(), e.pool, 1)
	if err != nil || len(rs) != 1 {
		t.Fatalf("runs = %v, %v", rs, err)
	}
	return rs[0]
}

func TestRunLockAndStaleRecovery(t *testing.T) {
	e := newEnv(t)
	ctx := t.Context()
	// A running row whose job is gone is stale and is failed by the next run.
	if _, err := startRun(ctx, e.pool, TriggerManual, nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := startRun(ctx, e.pool, TriggerManual, nil, time.Now()); !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("second start = %v", err)
	}
	if err := e.svc.Run(ctx, TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	rs, _ := recentRuns(ctx, e.pool, 10)
	if len(rs) != 2 || rs[1].Status != "failed" || !strings.Contains(*rs[1].Error, "interrupted") {
		t.Fatalf("runs = %+v", rs)
	}
}

func TestNotConfigured(t *testing.T) {
	e := newEnv(t)
	e.svc.d.SpoolDir = ""
	if err := e.svc.Run(t.Context(), TriggerManual, nil); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("err = %v", err)
	}
	if rs, _ := recentRuns(t.Context(), e.pool, 10); len(rs) != 0 {
		t.Fatal("an unconfigured run left a record")
	}
}

func TestSettingsValidation(t *testing.T) {
	for v, ok := range map[string]bool{"03:30": true, "23:59": true, "24:00": false, "3:30": false, "0330": false} {
		if err := validate(SettingTime.Key(), v); (err == nil) != ok {
			t.Errorf("time %q: err = %v", v, err)
		}
	}
}

func TestNextRun(t *testing.T) {
	loc, _ := time.LoadLocation(Location)
	at := func(y int, mo time.Month, d, h, m int) time.Time { return time.Date(y, mo, d, h, m, 0, 0, loc) }
	if got, want := NextRun("03:30", at(2026, 11, 27, 1, 0)), at(2026, 11, 27, 3, 30); !got.Equal(want) {
		t.Errorf("before: %v, want %v", got, want)
	}
	if got, want := NextRun("03:30", at(2026, 11, 27, 3, 30)), at(2026, 11, 28, 3, 30); !got.Equal(want) {
		t.Errorf("at: %v, want %v", got, want)
	}
	// Across the spring DST change the wall-clock time holds.
	if got, want := NextRun("03:30", at(2027, 3, 13, 12, 0)), at(2027, 3, 14, 3, 30); !got.Equal(want) {
		t.Errorf("dst: %v, want %v", got, want)
	}
}

func validate(key, v string) error {
	def, ok := settings.Lookup(key)
	if !ok {
		return fmt.Errorf("unknown setting %s", key)
	}
	raw, _ := json.Marshal(v)
	_, err := def.Decode(raw)
	return err
}
