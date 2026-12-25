package backup

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/jobs"
)

// Status is what Admin → Backups shows.
type Status struct {
	Enabled, Configured bool
	Time, Timezone      string
	NextRunAt           *time.Time
	Runs                []Run
}

// Status gathers the page.
func (s *Service) Status(ctx context.Context) (Status, error) {
	st := Status{
		Enabled:    FlagEnabled.Get(s.d.Settings),
		Configured: s.Configured(),
		Time:       SettingTime.Get(s.d.Settings),
		Timezone:   Location,
	}
	if st.Enabled {
		n := NextRun(st.Time, s.d.Now())
		st.NextRunAt = &n
	}
	err := s.syncShipping(ctx)
	if err != nil {
		return st, err
	}
	st.Runs, err = recentRuns(ctx, s.d.Pool, 30)
	return st, err
}

// Health is the overview's backup tile.
type Health struct {
	Enabled bool
	LastOK  *time.Time
	// LastStatus and LastError describe the newest run.
	LastStatus string
	LastError  string
	// Stale: enabled, but the newest run failed or no run succeeded in 36 h.
	Stale bool
}

const staleAfter = 36 * time.Hour

// Health summarises backup health for the overview.
func (s *Service) Health(ctx context.Context) (Health, error) {
	h := Health{Enabled: FlagEnabled.Get(s.d.Settings)}
	if err := s.syncShipping(ctx); err != nil {
		return h, err
	}
	runs, err := recentRuns(ctx, s.d.Pool, 50)
	if err != nil {
		return h, err
	}
	last, lastOK := lastRuns(runs)
	if last != nil {
		h.LastStatus = last.Status
		if last.Error != nil {
			h.LastError = *last.Error
		}
	}
	if lastOK != nil {
		h.LastOK = lastOK.FinishedAt
	}
	if h.Enabled {
		h.Stale = h.LastStatus == "failed" || h.LastOK == nil || s.d.Now().Sub(*h.LastOK) > staleAfter
	}
	return h, nil
}

// Sweepers prune old run records (the retention job).
func Sweepers(pool *pgxpool.Pool) []jobs.Sweeper {
	return []jobs.Sweeper{{
		Name: "backup_run",
		Days: SettingRunRetentionDays,
		Sweep: func(ctx context.Context, before time.Time) (int64, error) {
			tag, err := pool.Exec(ctx, `DELETE FROM backup_run WHERE started_at < $1 AND status <> 'running'`, before)
			return tag.RowsAffected(), err
		},
	}}
}
