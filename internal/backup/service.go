// Package backup makes nightly backups of the database and blobs: pg_dump
// (custom format) and a tar of the blob directory, written into a sealpost
// spool. Sealpost encrypts and ships them. Restore (`stockpot restore`) loads
// what `sealpost restore` gets back.
package backup

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/settings"
)

// Deps are what the service needs.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	// BlobDir is the directory tarred as the blobs file.
	BlobDir string
	// DatabaseURL is passed to pg_dump; empty means libpq's PG* variables.
	DatabaseURL string
	// PGDump is the pg_dump binary ("pg_dump" from PATH when empty).
	PGDump string
	// SchemaVersion reports the applied migration version for the manifest.
	SchemaVersion func(context.Context) (int64, error)
	// SpoolDir is the sealpost job directory; empty turns backups off.
	SpoolDir string
	// Now is replaceable in tests.
	Now func() time.Time
}

// Service runs backups.
type Service struct {
	client *jobs.Client
	d      Deps
}

// NewService returns a service.
func NewService(d Deps) *Service {
	if d.PGDump == "" {
		d.PGDump = "pg_dump"
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{d: d}
}

// ErrNotConfigured means there is no spool to write to.
var ErrNotConfigured = errors.New("backups are not configured: set STOCKPOT_BACKUP_SPOOL_DIR to the sealpost spool")

// Configured reports whether a run could start.
func (s *Service) Configured() bool { return s.d.SpoolDir != "" }

// Run makes a backup into the sealpost spool and records it in backup_run,
// errors included. It fails fast with ErrAlreadyRunning.
func (s *Service) Run(ctx context.Context, trigger string, jobID *int64) error {
	if !s.Configured() {
		return ErrNotConfigured
	}
	if err := failStale(ctx, s.d.Pool); err != nil {
		return err
	}
	return s.runSpool(ctx, trigger, jobID)
}

// dumpDatabase streams pg_dump's custom format into w.
func (s *Service) dumpDatabase(ctx context.Context, w io.Writer) error {
	args := []string{"--format=custom", "--no-owner", "--compress=0"}
	if s.d.DatabaseURL != "" {
		args = append(args, "--dbname="+s.d.DatabaseURL)
	}
	cmd := exec.CommandContext(ctx, s.d.PGDump, args...) //nolint:gosec // binary from our own config, no shell
	var stderr limitedBuffer
	cmd.Stdout, cmd.Stderr = w, &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("pg_dump: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

// tarBlobs streams the blob directory as a tar archive (paths relative to
// the directory). A missing directory is an empty archive. Blobs are
// content-addressed and immutable, so a file vanishing mid-walk (deleted
// by the app) is skipped, not an error.
func (s *Service) tarBlobs(ctx context.Context, w io.Writer) error {
	tw := tar.NewWriter(w)
	root := s.d.BlobDir
	if root != "" {
		err := filepath.WalkDir(root, func(path string, e fs.DirEntry, err error) error {
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if !e.Type().IsRegular() {
				return nil
			}
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			// Only well-formed blobs (<ab>/<cd>/<sha256>): skips in-flight
			// .upload-* temp files and anything else restore would not accept.
			if !blobName.MatchString(filepath.ToSlash(rel)) {
				return nil
			}
			return addFile(tw, path, filepath.ToSlash(rel))
		})
		if err != nil {
			return fmt.Errorf("tar blobs: %w", err)
		}
	}
	return tw.Close()
}

func addFile(tw *tar.Writer, path, name string) error {
	f, err := os.Open(path) //nolint:gosec // walked from our own blob directory
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: st.Size(), ModTime: st.ModTime(), Typeflag: tar.TypeReg}); err != nil {
		return err
	}
	_, err = io.Copy(tw, f)
	return err
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// limitedBuffer keeps the first 4 KiB written (pg_dump's stderr).
type limitedBuffer struct{ bytes.Buffer }

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := 4096 - b.Len(); room > 0 {
		b.Buffer.Write(p[:min(room, len(p))])
	}
	return len(p), nil
}
