package shopping

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/syncdb"
)

// tripSweepEvery is how often the idle-trip job runs.
const tripSweepEvery = 30 * time.Minute

// IdleTripsArgs is the periodic job that finishes forgotten trips.
type IdleTripsArgs struct{}

// Kind names the job in River's tables.
func (IdleTripsArgs) Kind() string { return "shopping.trips.idle" }

// InsertOpts allows one run at a time.
func (IdleTripsArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		MaxAttempts: 3,
		UniqueOpts:  river.UniqueOpts{ByState: []rivertype.JobState{rivertype.JobStateAvailable, rivertype.JobStateRunning, rivertype.JobStateRetryable, rivertype.JobStateScheduled, rivertype.JobStatePending}},
	}
}

// IdleTripsWorker runs the idle-trip job.
type IdleTripsWorker struct {
	river.WorkerDefaults[IdleTripsArgs]
	Pool *pgxpool.Pool
	Now  func() time.Time
}

// Timeout bounds one run.
func (*IdleTripsWorker) Timeout(*river.Job[IdleTripsArgs]) time.Duration { return 5 * time.Minute }

// Work finishes the idle trips.
func (w *IdleTripsWorker) Work(ctx context.Context, _ *river.Job[IdleTripsArgs]) error {
	now := time.Now
	if w.Now != nil {
		now = w.Now
	}
	_, err := FinishIdleTrips(ctx, w.Pool, now())
	return err
}

// IdleTripsRegistrar adds the idle-trip worker to a jobs.Deps.
func IdleTripsRegistrar(pool *pgxpool.Pool) func(*river.Workers) error {
	return func(ws *river.Workers) error { return river.AddWorkerSafely(ws, &IdleTripsWorker{Pool: pool}) }
}

// IdleTripsJob is the schedule to pass to jobs.Deps.Periodic.
func IdleTripsJob() *river.PeriodicJob {
	return river.NewPeriodicJob(
		river.PeriodicInterval(tripSweepEvery),
		func() (river.JobArgs, *river.InsertOpts) { return IdleTripsArgs{}, nil },
		&river.PeriodicJobOpts{ID: "shopping.trips.idle", RunOnStart: true},
	)
}

// FinishIdleTrips finishes every open trip with no tick (and no start) in the
// last TripIdle, as of its last activity, and returns how many it finished.
func FinishIdleTrips(ctx context.Context, pool *pgxpool.Pool, now time.Time) (int, error) {
	rows, err := pool.Query(ctx, `SELECT t.id, t.household_id, greatest(t.started_at, max(s.checked_at))
		FROM shopping_trip t LEFT JOIN shopping_item s ON s.trip_id = t.id AND s.checked_at IS NOT NULL
		WHERE t.finished_at IS NULL AND t.deleted_at IS NULL
		GROUP BY t.id
		HAVING greatest(t.started_at, max(s.checked_at)) < $1`, now.Add(-TripIdle))
	if err != nil {
		return 0, err
	}
	type idle struct {
		id, hh uuid.UUID
		last   time.Time
	}
	trips, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (idle, error) {
		var t idle
		err := r.Scan(&t.id, &t.hh, &t.last)
		return t, err
	})
	if err != nil {
		return 0, err
	}
	n := 0
	var errs []error
	for _, t := range trips {
		closed := false
		err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			if err := syncdb.LockHousehold(ctx, tx, t.hh); err != nil {
				return err
			}
			// A tick may have landed since the scan: only finish what is still idle.
			var still bool
			if err := tx.QueryRow(ctx, `SELECT NOT EXISTS (SELECT 1 FROM shopping_item WHERE trip_id = $1 AND checked_at >= $2)`,
				t.id, now.Add(-TripIdle)).Scan(&still); err != nil || !still {
				return err
			}
			var err error
			if closed, err = FinishTrip(ctx, tx, t.hh, t.id, t.last); err != nil || !closed {
				return err
			}
			actx := audit.WithActor(ctx, uuid.Nil, t.hh)
			return audit.Record(actx, tx, "shopping.trip.idle_finish", audit.Target{Type: "shopping_trip", ID: t.id.String()}, nil, map[string]any{"lastActivity": t.last})
		})
		if err != nil { // one bad trip must not keep the others open
			errs = append(errs, fmt.Errorf("trip %s: %w", t.id, err))
			continue
		}
		if closed {
			n++
		}
	}
	return n, errors.Join(errs...)
}
