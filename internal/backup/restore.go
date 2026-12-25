package backup

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
)

// RestoreOptions drive Restore.
type RestoreOptions struct {
	// DatabaseURL is the database to restore into: freshly created and NOT
	// migrated (pg_restore creates the schema; migrate afterwards, or just
	// start the app). Empty means libpq's PG* variables.
	DatabaseURL string
	// BlobDir receives the blobs.
	BlobDir string
	// PGRestore is the pg_restore binary ("pg_restore" when empty).
	PGRestore string
	// Logf reports progress; may be nil.
	Logf func(format string, args ...any)
}

// Restore loads a directory written by Export (what `sealpost restore` gets
// back). The database must be empty: pg_restore runs in one transaction
// without --clean, so a non-empty target fails and changes nothing.
func Restore(ctx context.Context, dir string, o RestoreOptions) error {
	logf := o.Logf
	if logf == nil {
		logf = func(string, ...any) {}
	}
	dump, err := os.Open(filepath.Join(dir, dbFile)) //nolint:gosec // operator-named directory
	if err != nil {
		return err
	}
	defer func() { _ = dump.Close() }()
	blobs, err := os.Open(filepath.Join(dir, blobsFile)) //nolint:gosec // operator-named directory
	if err != nil {
		return err
	}
	defer func() { _ = blobs.Close() }()
	// Blobs first: writing them is idempotent (atomic, content-addressed), so
	// a failure leaves the database untouched and the command can be re-run.
	logf("restoring blobs")
	if err := o.restoreBlobs(ctx, blobs, logf); err != nil {
		return fmt.Errorf("blobs: %w", err)
	}
	logf("restoring database")
	if err := o.restoreDB(ctx, dump); err != nil {
		return fmt.Errorf("database: %w", err)
	}
	// The dump contains the backup run that made it, still "running". Close
	// it, or the restored instance shows a phantom backup in progress.
	if err := o.closePhantomRun(ctx); err != nil {
		logf("warning: could not clear the in-progress backup recorded in the dump: %v", err)
	}
	return nil
}

// closePhantomRun fails backup runs left "running" by the dump and cancels
// their queued River jobs, so a restored instance doesn't resume them.
func (o RestoreOptions) closePhantomRun(ctx context.Context) error {
	conn, err := pgx.Connect(ctx, o.DatabaseURL)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close(ctx) }()
	tx, err := conn.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `UPDATE backup_run SET status = 'failed', finished_at = now(),
		error = 'restored from a backup taken while this run was in progress' WHERE status IN ('running', 'shipping')`); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM river_job WHERE kind = 'backup.run' AND state NOT IN ('completed', 'discarded', 'cancelled')`); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (o RestoreOptions) restoreDB(ctx context.Context, r io.Reader) error {
	bin := o.PGRestore
	if bin == "" {
		bin = "pg_restore"
	}
	args := []string{"--no-owner", "--single-transaction", "--exit-on-error"}
	if o.DatabaseURL != "" {
		args = append(args, "--dbname="+o.DatabaseURL)
	}
	cmd := exec.CommandContext(ctx, bin, args...) //nolint:gosec // operator-supplied binary and target
	var stderr limitedBuffer
	cmd.Stdin, cmd.Stderr = r, &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("pg_restore: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

var blobName = regexp.MustCompile(`^[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$`)

func (o RestoreOptions) restoreBlobs(ctx context.Context, r io.Reader, logf func(string, ...any)) error {
	if err := os.MkdirAll(o.BlobDir, 0o700); err != nil {
		return err
	}
	tr := tar.NewReader(r)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if h.Typeflag != tar.TypeReg || !blobName.MatchString(h.Name) {
			// Never extract anything but well-formed blob paths (this also
			// rules out "..", absolute paths and links); skip the rest.
			if h.Typeflag != tar.TypeDir {
				logf("skipping unexpected archive entry %q", h.Name)
			}
			continue
		}
		dst := filepath.Join(o.BlobDir, filepath.FromSlash(h.Name))
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return err
		}
		if err := writeAtomic(dst, tr); err != nil {
			return err
		}
	}
}

func writeAtomic(dst string, r io.Reader) error {
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".restore-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if _, err := io.Copy(tmp, r); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), dst)
}
