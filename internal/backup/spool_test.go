package backup

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// newSpool turns on the sealpost destination with a spool like the module's.
func (e *env) newSpool(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	for _, d := range []string{"incoming", "ready", "status/runs"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o770); err != nil {
			t.Fatal(err)
		}
	}
	e.svc.d.SpoolDir = dir
	return dir
}

func (e *env) sealpostRun(t *testing.T) Run {
	t.Helper()
	runs, err := recentRuns(t.Context(), e.pool, 10)
	if err != nil {
		t.Fatal(err)
	}
	r, _ := lastRuns(runs, DestinationSealpost)
	if r == nil {
		t.Fatal("no sealpost run")
	}
	return *r
}

func TestSpoolExportAndRestore(t *testing.T) {
	e := newEnv(t, 0)
	hashes := e.seed(t, 50, 4)
	spool := e.newSpool(t)
	// The service's umask is 0077; the shipper still needs group access.
	old := syscall.Umask(0o077)
	defer syscall.Umask(old)

	if err := e.svc.Run(t.Context(), TriggerManual, nil); err != nil {
		t.Fatal(err)
	}
	run := e.sealpostRun(t)
	if run.Status != "shipping" || run.FinishedAt != nil {
		t.Fatalf("run = %+v", run)
	}
	if n := len(e.tg.Messages()); n != 0 {
		t.Fatalf("%d Telegram messages with sealpost on", n)
	}
	dir := filepath.Join(spool, "ready", run.ID.String())
	for path, mode := range map[string]os.FileMode{dir: 0o770, filepath.Join(dir, dbFile): 0o640, filepath.Join(dir, blobsFile): 0o640, filepath.Join(dir, manifestFile): 0o640} {
		fi, err := os.Stat(path)
		if err != nil || fi.Mode().Perm() != mode {
			t.Fatalf("%s: %v, %v", path, fi, err)
		}
	}

	if _, err := e.pool.Exec(t.Context(), `CREATE DATABASE from_dir`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = e.pool.Exec(context.Background(), `DROP DATABASE IF EXISTS from_dir WITH (FORCE)`) })
	url, blobs := connURL(e.pool, "from_dir"), t.TempDir()
	if err := RestoreDir(t.Context(), dir, RestoreOptions{DatabaseURL: url, BlobDir: blobs}); err != nil {
		t.Fatal(err)
	}
	rp, err := pgxpool.New(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer rp.Close()
	var rows, open int
	if err := rp.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM demo),
		(SELECT count(*) FROM backup_run WHERE status IN ('running', 'shipping'))`).Scan(&rows, &open); err != nil || rows != 50 || open != 0 {
		t.Fatalf("restored rows = %d, open runs = %d, %v", rows, open, err)
	}
	for h := range hashes {
		if _, err := os.Stat(filepath.Join(blobs, h[:2], h[2:4], h)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSpoolStatus(t *testing.T) {
	e := newEnv(t, 0)
	e.seed(t, 1, 1)
	spool := e.newSpool(t)
	for _, c := range []struct{ file, status string }{
		{"", "shipping"},
		{`{"state":"retrying","final":false,"error":{"message":"chat not found"}}`, "shipping"},
		{`{"state":"succeeded","final":true,"finished_at":"2026-12-22T03:31:00Z","seal":{"bytes":1234}}`, "ok"},
		{`{"state":"failed","final":true,"error":{"message":"chat not found"}}`, "failed"},
	} {
		if err := e.svc.runSpool(t.Context(), TriggerManual, nil); err != nil {
			t.Fatal(err)
		}
		id := e.sealpostRun(t).ID
		if c.file != "" {
			if err := os.WriteFile(filepath.Join(spool, "status", "runs", id.String()+".json"), []byte(c.file), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		st, err := e.svc.Status(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		var got Run
		for _, r := range st.Runs {
			if r.ID == id {
				got = r
			}
		}
		if got.Status != c.status || (c.status == "ok" && got.SizeBytes != 1234) || (c.status == "failed" && (got.Error == nil || got.FinishedAt == nil)) {
			t.Fatalf("%q: run = %+v", c.file, got)
		}
	}
	h, err := e.svc.Health(t.Context())
	if err != nil || h.LastStatus == "" {
		t.Fatalf("health = %+v, %v", h, err)
	}
}

// A failed export is recorded, and doesn't fall back to the channel.
func TestSpoolFailure(t *testing.T) {
	e := newEnv(t, 0)
	e.seed(t, 1, 1)
	e.svc.d.SpoolDir = filepath.Join(t.TempDir(), "missing")
	if err := e.svc.Run(t.Context(), TriggerManual, nil); err == nil {
		t.Fatal("run succeeded without a spool")
	}
	if r := e.sealpostRun(t); r.Status != "failed" || r.Error == nil {
		t.Fatalf("run = %+v", r)
	}
	if n := len(e.tg.Messages()); n != 0 {
		t.Fatalf("%d Telegram messages with sealpost on", n)
	}
}
