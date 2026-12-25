package backup

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Run is a backup_run row.
type Run struct {
	ID            uuid.UUID
	Trigger       string
	Status        string // running | shipping | ok | failed
	StartedAt     time.Time
	FinishedAt    *time.Time
	SizeBytes     int64
	AppVersion    string
	SchemaVersion *int64
	Error         *string
}

// ErrAlreadyRunning means another backup is in progress.
var ErrAlreadyRunning = errors.New("a backup is already running")

const runCols = `id, trigger, status, started_at, finished_at, size_bytes, app_version,
	schema_version, error`

func scanRun(row pgx.Row) (Run, error) {
	var r Run
	err := row.Scan(&r.ID, &r.Trigger, &r.Status, &r.StartedAt, &r.FinishedAt, &r.SizeBytes,
		&r.AppVersion, &r.SchemaVersion, &r.Error)
	return r, err
}

// failStale marks runs whose job is no longer running as failed (a crash or
// restart mid-backup), so they don't block the next one.
func failStale(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, `
		UPDATE backup_run SET status = 'failed', finished_at = now(), error = 'interrupted (the server stopped during the backup)'
		WHERE status = 'running'
		  AND (job_id IS NULL OR NOT EXISTS (SELECT 1 FROM river_job j WHERE j.id = backup_run.job_id AND j.state = 'running'))`)
	return err
}

func startRun(ctx context.Context, pool *pgxpool.Pool, trigger string, jobID *int64, now time.Time) (uuid.UUID, error) {
	var id uuid.UUID
	err := pool.QueryRow(ctx,
		`INSERT INTO backup_run (trigger, status, job_id, started_at) VALUES ($1, 'running', $2, $3) RETURNING id`,
		trigger, jobID, now).Scan(&id)
	var pe *pgconn.PgError
	if errors.As(err, &pe) && pe.Code == "23505" {
		return id, ErrAlreadyRunning
	}
	return id, err
}

func finishFailed(ctx context.Context, pool *pgxpool.Pool, id uuid.UUID, msg string, now time.Time) error {
	_, err := pool.Exec(ctx, `UPDATE backup_run SET status = 'failed', finished_at = $2, error = $3 WHERE id = $1`, id, now, msg)
	return err
}

func recentRuns(ctx context.Context, pool *pgxpool.Pool, limit int) ([]Run, error) {
	rows, err := pool.Query(ctx, `SELECT `+runCols+` FROM backup_run ORDER BY started_at DESC LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Run
	for rows.Next() {
		r, err := scanRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// lastRuns returns the newest run and the newest successful one.
func lastRuns(runs []Run) (last, lastOK *Run) {
	for i := range runs {
		if runs[i].Status == "ok" {
			return &runs[0], &runs[i]
		}
	}
	if len(runs) == 0 {
		return nil, nil
	}
	return &runs[0], nil
}
