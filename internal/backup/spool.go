package backup

// The sealpost destination: a backup is exported as plain files into this
// app's sealpost spool, and sealpost compresses, encrypts and ships them,
// then writes the outcome back under status/. The app holds no key or token.
// Contract: https://github.com/a-jay98/sealpost/blob/master/docs/design.md

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/buildinfo"
)

// Destinations of a run.
const (
	DestinationTelegram = "telegram"
	DestinationSealpost = "sealpost"
)

// Files of an export.
const (
	dbFile       = "db.dump"       // pg_dump custom format
	blobsFile    = "blobs.tar"     // the blob directory
	manifestFile = "sealpost.json" // sealpost's producer manifest
)

// Export writes everything Stockpot stores into dir: the database, the blob
// directory and a manifest. The secret key is not part of it (see
// docs/restore.md). Files are group-readable for the shipper.
func (s *Service) Export(ctx context.Context, dir string) error {
	labels := map[string]string{}
	if s.d.SchemaVersion != nil {
		v, err := s.d.SchemaVersion(ctx)
		if err != nil {
			return fmt.Errorf("schema version: %w", err)
		}
		labels["schema_version"] = strconv.FormatInt(v, 10)
	}
	manifest := func(_ context.Context, w io.Writer) error {
		return json.NewEncoder(w).Encode(map[string]any{
			"version":    1,
			"created_at": s.d.Now().UTC().Format(time.RFC3339),
			"producer":   map[string]string{"name": "stockpot", "version": buildinfo.Get().Version},
			"labels":     labels,
		})
	}
	for _, f := range []struct {
		name    string
		produce func(context.Context, io.Writer) error
	}{{dbFile, s.dumpDatabase}, {blobsFile, s.tarBlobs}, {manifestFile, manifest}} {
		if err := exportFile(ctx, filepath.Join(dir, f.name), f.produce); err != nil {
			return fmt.Errorf("%s: %w", f.name, err)
		}
	}
	return nil
}

func exportFile(ctx context.Context, path string, produce func(context.Context, io.Writer) error) (err error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600) //nolint:gosec // inside the export directory
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	if err := produce(ctx, f); err != nil {
		return err
	}
	// Chmod, not the mode above: the unit's umask would strip group read.
	return f.Chmod(0o640) //nolint:gosec // the shipper reads it through the group
}

// runSpool makes one backup into the spool. It leaves the run 'shipping';
// syncShipping records how sealpost got on.
func (s *Service) runSpool(ctx context.Context, trigger string, jobID *int64) error {
	id, err := startRun(ctx, s.d.Pool, DestinationSealpost, trigger, jobID, s.d.Now())
	if err != nil {
		return err
	}
	err = s.commit(ctx, id.String())
	// The run's own context may be cancelled (shutdown): record anyway.
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if err != nil {
		slog.ErrorContext(ctx, "backup export failed", "run", id, "err", err)
		if ferr := finishFailed(rctx, s.d.Pool, id, truncate(err.Error(), 2000), s.d.Now()); ferr != nil {
			slog.ErrorContext(ctx, "backup: record failure", "run", id, "err", ferr)
		}
		return fmt.Errorf("sealpost: %w", err)
	}
	version := int64(0)
	if s.d.SchemaVersion != nil {
		if version, err = s.d.SchemaVersion(rctx); err != nil {
			return fmt.Errorf("schema version: %w", err)
		}
	}
	_, err = s.d.Pool.Exec(rctx, `UPDATE backup_run SET status = 'shipping', app_version = $2, schema_version = $3
		WHERE id = $1`, id, buildinfo.Get().Version, version)
	return err
}

// commit exports into incoming/<run> and renames it into ready/, which is
// what starts the shipper.
func (s *Service) commit(ctx context.Context, run string) error {
	incoming := filepath.Join(s.d.SpoolDir, "incoming")
	removeLeftovers(ctx, incoming)
	dir := filepath.Join(incoming, run)
	if err := os.Mkdir(dir, 0o700); err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(dir) }() // nothing left once renamed
	if err := s.Export(ctx, dir); err != nil {
		return err
	}
	// The shipper moves and deletes the run through the group.
	if err := os.Chmod(dir, 0o770); err != nil { //nolint:gosec // see above
		return err
	}
	return os.Rename(dir, filepath.Join(s.d.SpoolDir, "ready", run))
}

// removeLeftovers drops exports a crash left half-written. Only one backup
// runs at a time, so anything here named like a run is dead.
func removeLeftovers(ctx context.Context, incoming string) {
	entries, err := os.ReadDir(incoming)
	if err != nil {
		return
	}
	for _, e := range entries {
		if _, err := uuid.Parse(e.Name()); err == nil {
			if err := os.RemoveAll(filepath.Join(incoming, e.Name())); err != nil {
				slog.WarnContext(ctx, "backup: remove leftover export", "run", e.Name(), "err", err)
			}
		}
	}
}

// shipStatus is the part of sealpost's status file Stockpot reads.
type shipStatus struct {
	State      string     `json:"state"`
	Final      bool       `json:"final"`
	FinishedAt *time.Time `json:"finished_at"`
	Seal       *struct {
		Bytes int64 `json:"bytes"`
	} `json:"seal"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

// syncShipping brings 'shipping' runs up to date with sealpost's status files.
// It runs when the status is read, so nothing has to poll.
func (s *Service) syncShipping(ctx context.Context) error {
	if s.d.SpoolDir == "" {
		return nil
	}
	rows, err := s.d.Pool.Query(ctx, `SELECT id FROM backup_run WHERE status = 'shipping'`)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return err
	}
	for _, id := range ids {
		b, err := os.ReadFile(filepath.Join(s.d.SpoolDir, "status", "runs", id.String()+".json"))
		if errors.Is(err, fs.ErrNotExist) {
			continue // not picked up yet
		}
		var st shipStatus
		if err == nil {
			err = json.Unmarshal(b, &st)
		}
		if err != nil {
			slog.WarnContext(ctx, "backup: read sealpost status", "run", id, "err", err)
			continue
		}
		status, size, msg := "shipping", int64(0), (*string)(nil)
		if st.Seal != nil {
			size = st.Seal.Bytes
		}
		if st.Error != nil {
			m := truncate(st.Error.Message, 2000)
			msg = &m
		}
		finished := st.FinishedAt
		switch {
		case st.State == "succeeded":
			status, msg = "ok", nil
		case st.State == "failed" && st.Final:
			status = "failed"
		default: // still going, or waiting for a retry
			finished = nil
		}
		if status != "shipping" && finished == nil {
			now := s.d.Now()
			finished = &now
		}
		if _, err := s.d.Pool.Exec(ctx, `UPDATE backup_run SET status = $2, size_bytes = $3, error = $4, finished_at = $5
			WHERE id = $1 AND status = 'shipping'`, id, status, size, msg, finished); err != nil {
			return err
		}
	}
	return nil
}
