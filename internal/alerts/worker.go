package alerts

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/a-jay98/stockpot/internal/jobs"
)

// KindExpiryDigest is the kind of the daily digest notification.
const KindExpiryDigest = "expiry_digest"

// runEvery is the job's cadence: fine enough for digest times on the quarter
// hour.
const runEvery = 15 * time.Minute

// Args is the periodic alerts job.
type Args struct{}

// Kind names the job in River's tables.
func (Args) Kind() string { return "alerts.expiry" }

// InsertOpts allows one run at a time, so runs never overlap.
func (Args) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		MaxAttempts: 3,
		UniqueOpts:  river.UniqueOpts{ByState: []rivertype.JobState{rivertype.JobStateAvailable, rivertype.JobStateRunning, rivertype.JobStateRetryable, rivertype.JobStateScheduled, rivertype.JobStatePending}},
	}
}

// Worker runs the alerts job.
type Worker struct {
	river.WorkerDefaults[Args]
	svc *Service
}

// Timeout bounds one run.
func (*Worker) Timeout(*river.Job[Args]) time.Duration { return 10 * time.Minute }

// Work creates the due digests, thaw reminders and key reminders.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error {
	if !FlagEnabled.Get(w.svc.d.Settings) {
		return nil
	}
	return w.svc.Run(ctx)
}

// Registrar adds the worker to a jobs.Deps.
func (s *Service) Registrar() func(*river.Workers) error {
	return func(ws *river.Workers) error { return river.AddWorkerSafely(ws, &Worker{svc: s}) }
}

// PeriodicJob is the schedule to pass to jobs.Deps.Periodic.
func PeriodicJob() *river.PeriodicJob {
	return river.NewPeriodicJob(
		river.PeriodicInterval(runEvery),
		func() (river.JobArgs, *river.InsertOpts) { return Args{}, nil },
		&river.PeriodicJobOpts{ID: "alerts", RunOnStart: true},
	)
}

// Run creates the digests, thaw reminders and key reminders that are due.
// Per-recipient failures are logged and do not stop the others; database errors fail the run (River retries).
func (s *Service) Run(ctx context.Context) error { return s.generate(ctx, s.d.Now()) }

type recipient struct {
	user, household uuid.UUID
	prefs           Prefs
}

func (s *Service) recipients(ctx context.Context) ([]recipient, error) {
	rows, err := s.d.Pool.Query(ctx, `
		SELECT m.user_id, m.household_id, p.digest_time, p.lead_days, p.low_alerts, p.thaw_alerts
		FROM membership m
		JOIN app_user u ON u.id = m.user_id AND u.status = 'active'
		LEFT JOIN notification_pref p ON p.user_id = m.user_id
		ORDER BY m.user_id, m.household_id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (rc recipient, err error) {
		var digest *string
		var lead *int
		var low, thaw *bool
		if err = r.Scan(&rc.user, &rc.household, &digest, &lead, &low, &thaw); err != nil {
			return
		}
		rc.prefs = s.resolve(digest, lead, low, thaw)
		return
	})
}

// lowExpr is true for a stock item flagged running low.
const lowExpr = `coalesce(s.low OR s.level IN ('low', 'almost_out'), false)`

// candidates are the household's items that may belong in a digest: expiring
// within lead days (or already expired) or flagged low. For low items it also
// reports whether they are on the shopping list and whether user already had
// this low episode dealt with (uuid.Nil: never).
func candidates(ctx context.Context, q pgx.Tx, user, household uuid.UUID, today string, lead int) ([]Candidate, error) {
	rows, err := q.Query(ctx, `
		SELECT s.id, p.name, coalesce(l.name, ''), s.expires_on, `+lowExpr+`,
		       EXISTS (
		           SELECT 1 FROM shopping_item i
		           WHERE i.household_id = s.household_id AND i.deleted_at IS NULL AND i.checked_at IS NULL
		             AND (i.product_id = s.product_id OR i.origin_stock_id = s.id)),
		       EXISTS (SELECT 1 FROM low_alert a WHERE a.user_id = $4 AND a.stock_item_id = s.id)
		FROM stock_item s
		JOIN product p ON p.id = s.product_id
		LEFT JOIN location l ON l.id = s.location_id
		WHERE s.household_id = $1 AND s.deleted_at IS NULL
		  AND NOT (s.amount_kind = 'exact' AND coalesce(s.quantity, 1) <= 0)
		  AND (`+lowExpr+` OR s.expires_on <= $2::date + $3::int)
		ORDER BY s.expires_on NULLS LAST, lower(p.name), s.id`, household, today, lead, user)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (c Candidate, err error) {
		err = r.Scan(&c.ID, &c.Name, &c.Location, &c.ExpiresOn, &c.Low, &c.OnList, &c.Alerted)
		return
	})
}

// endLowEpisodes forgets alerted items that are no longer running low (or are
// finished or deleted), so their next low episode alerts again.
func (s *Service) endLowEpisodes(ctx context.Context) error {
	_, err := s.d.Pool.Exec(ctx, `
		DELETE FROM low_alert a USING stock_item s
		WHERE s.id = a.stock_item_id
		  AND (s.deleted_at IS NOT NULL OR NOT `+lowExpr+`
		       OR (s.amount_kind = 'exact' AND coalesce(s.quantity, 1) <= 0))`)
	return err
}

// generate creates the digests that are due: one per user, household and
// local day, even across overlapping runs (digest_run is the claim).
func (s *Service) generate(ctx context.Context, now time.Time) error {
	if err := s.remindKeys(ctx, now); err != nil {
		return err
	}
	if err := s.endLowEpisodes(ctx); err != nil {
		return err
	}
	rcs, err := s.recipients(ctx)
	if err != nil {
		return err
	}
	for _, rc := range rcs {
		day, due := DigestDay(now, rc.prefs.DigestTime)
		if !due {
			continue
		}
		if err := s.generateOne(ctx, rc, day); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			slog.ErrorContext(ctx, "alerts: digest failed", "user", rc.user, "household", rc.household, "err", err)
		}
	}
	return s.remindThaw(ctx, now, rcs)
}

func (s *Service) generateOne(ctx context.Context, rc recipient, day string) error {
	tx, err := s.d.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tag, err := tx.Exec(ctx, `INSERT INTO digest_run (user_id, household_id, day) VALUES ($1, $2, $3::date) ON CONFLICT DO NOTHING`, rc.user, rc.household, day)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return nil // already evaluated today
	}
	cands, err := candidates(ctx, tx, rc.user, rc.household, day, rc.prefs.LeadDays)
	if err != nil {
		return err
	}
	handled := lowFilter(cands, rc.prefs.LowAlerts)
	d, err := Classify(cands, day, rc.prefs.LeadDays)
	if err != nil {
		return err
	}
	for _, it := range d.Low {
		handled = append(handled, it.ID)
	}
	if len(handled) > 0 {
		if _, err := tx.Exec(ctx, `
			INSERT INTO low_alert (user_id, stock_item_id) SELECT $1, unnest($2::uuid[])
			ON CONFLICT DO NOTHING`, rc.user, handled); err != nil {
			return err
		}
	}
	if !d.Empty() {
		var id uuid.UUID
		err := tx.QueryRow(ctx, `
			INSERT INTO notification (user_id, household_id, kind, title, body, payload, dedupe_key, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			ON CONFLICT (user_id, dedupe_key) DO NOTHING RETURNING id`,
			rc.user, rc.household, KindExpiryDigest, d.Title(), d.Body(), d, "digest:"+day+":"+rc.household.String(), s.d.Now()).Scan(&id)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err == nil {
			if _, err := tx.Exec(ctx, `UPDATE digest_run SET notification_id = $4 WHERE user_id = $1 AND household_id = $2 AND day = $3::date`, rc.user, rc.household, day, id); err != nil {
				return err
			}
		}
	}
	return tx.Commit(ctx)
}

// Sweepers prune old notifications and digest runs.
func Sweepers(s *Service) []jobs.Sweeper {
	return []jobs.Sweeper{
		{
			Name: "notification", Days: SettingNotificationDays,
			Sweep: func(ctx context.Context, before time.Time) (int64, error) {
				// A key's reminder is what stops a second one, so it stays as long as the key works.
				tag, err := s.d.Pool.Exec(ctx, `DELETE FROM notification
					WHERE created_at < $1 AND (kind <> $2 OR (payload->>'expiresAt')::timestamptz < $1)`, before, KindKeyExpiring)
				return tag.RowsAffected(), err
			},
		},
		{
			Name: "digest_run", Days: SettingNotificationDays,
			Sweep: func(ctx context.Context, before time.Time) (int64, error) {
				tag, err := s.d.Pool.Exec(ctx, `DELETE FROM digest_run WHERE day < $1::date`, before)
				return tag.RowsAffected(), err
			},
		},
	}
}
