// Package storelogo looks for logos of stores the app has no built-in logo
// for, in the background: an LLM names the chain, then its Wikidata logo or
// its website's app icon is fetched, cropped and offered to the household
// as a suggestion to accept or reject (store.logo_state 'pending').
package storelogo

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/recipes/importer"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/syncdb"
)

// FlagEnabled turns the job on or off.
var FlagEnabled = settings.Define(settings.Def[bool]{
	Key:         "flag.store_logos",
	Default:     true,
	Description: "Look for logos of stores the app doesn't know, in the background (one small LLM call per store), and offer them to accept or reject.",
})

// Tuning that is not a setting.
const (
	runEvery    = 15 * time.Minute
	batchSize   = 5
	retryAfter  = 24 * time.Hour
	cacheTTL    = 30 * 24 * time.Hour
	findTimeout = 90 * time.Second
)

// Deps are what the service needs.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	Finder   interface {
		Find(ctx context.Context, name, region string) (Found, error)
	}
	// Upload stores a household image and returns its blob ref.
	Upload func(ctx context.Context, hh uuid.UUID, contentType string, data []byte) (string, error)
	// HasBuiltInLogo reports a store name the app already has a logo for.
	HasBuiltInLogo func(name string) bool
	Logger         *slog.Logger
	Now            func() time.Time
}

// Service runs the logo search.
type Service struct{ d Deps }

// New returns a service over d.
func New(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	return &Service{d: d}
}

type todo struct {
	id, hh       uuid.UUID
	name, region string
}

// Run looks for logos for up to batchSize stores and reports how many it
// offered.
func (s *Service) Run(ctx context.Context) (int, error) {
	if !FlagEnabled.Get(s.d.Settings) {
		return 0, nil
	}
	rows, err := s.d.Pool.Query(ctx, `SELECT id, household_id, name, coalesce(region, '') FROM store
		WHERE logo_state IS NULL AND deleted_at IS NULL AND (logo_checked_at IS NULL OR logo_checked_at < $1)
		ORDER BY logo_checked_at NULLS FIRST, created_at LIMIT $2`, s.d.Now().Add(-retryAfter), batchSize)
	if err != nil {
		return 0, err
	}
	stores, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (todo, error) {
		var t todo
		err := r.Scan(&t.id, &t.hh, &t.name, &t.region)
		return t, err
	})
	if err != nil {
		return 0, err
	}
	offered := 0
	var errs []error
	for _, t := range stores {
		ok, err := s.one(ctx, t)
		if errors.Is(err, llm.ErrDeferred) {
			break // quota is low: the rest wait for the next run
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("store %s: %w", t.id, err))
		}
		if ok {
			offered++
		}
	}
	return offered, errors.Join(errs...)
}

// one looks for one store's logo and records the outcome.
func (s *Service) one(ctx context.Context, t todo) (bool, error) {
	if s.d.HasBuiltInLogo != nil && s.d.HasBuiltInLogo(t.name) {
		return false, s.record(ctx, t, "none", "", 0, "built-in")
	}
	fctx, cancel := context.WithTimeout(ctx, findTimeout)
	defer cancel()
	found, err := s.d.Finder.Find(fctx, t.name, t.region)
	var p Prepared
	if err == nil {
		p, err = prepare(found.Image)
	}
	switch {
	case errors.Is(err, ErrNotFound), errors.Is(err, errBadLogo):
		s.d.Logger.InfoContext(ctx, "store logo: none", "store", t.id, "err", err)
		return false, s.record(ctx, t, "none", "", 0, "")
	case errors.Is(err, llm.ErrDeferred):
		return false, err
	case err != nil:
		// Network, provider or site trouble: look again tomorrow.
		s.d.Logger.WarnContext(ctx, "store logo: lookup failed", "store", t.id, "err", err)
		return false, s.record(ctx, t, "", "", 0, "")
	}
	ref, err := s.d.Upload(ctx, t.hh, "image/png", p.PNG)
	if err != nil {
		return false, fmt.Errorf("upload: %w", err)
	}
	return true, s.record(ctx, t, "pending", ref, p.Aspect, found.Source)
}

// record saves the outcome, unless the store was renamed or answered
// meanwhile. state "" leaves it unlooked-for until retryAfter.
func (s *Service) record(ctx context.Context, t todo, state, ref string, aspect float64, source string) error {
	return pgx.BeginFunc(ctx, s.d.Pool, func(tx pgx.Tx) error {
		if err := syncdb.LockHousehold(ctx, tx, t.hh); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE store SET logo_state = nullif($3, ''), logo_blob = nullif($4, ''),
			logo_aspect = CASE WHEN $5::real > 0 THEN $5::real END, logo_source = nullif($6, ''), logo_checked_at = $7
			WHERE id = $1 AND name = $2 AND logo_state IS NULL AND deleted_at IS NULL`,
			t.id, t.name, state, ref, aspect, source, s.d.Now())
		return err
	})
}

// Args is the periodic job.
type Args struct{}

// Kind names the job in River's tables.
func (Args) Kind() string { return "store.logos" }

// InsertOpts allows one run at a time.
func (Args) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		MaxAttempts: 3,
		UniqueOpts:  river.UniqueOpts{ByState: []rivertype.JobState{rivertype.JobStateAvailable, rivertype.JobStateRunning, rivertype.JobStateRetryable, rivertype.JobStateScheduled, rivertype.JobStatePending}},
	}
}

// Worker runs the job.
type Worker struct {
	river.WorkerDefaults[Args]
	s *Service
}

// Timeout bounds one run.
func (*Worker) Timeout(*river.Job[Args]) time.Duration { return 10 * time.Minute }

// Work runs one batch.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error {
	_, err := w.s.Run(ctx)
	return err
}

// Registrar adds the worker to a jobs.Deps.
func (s *Service) Registrar() func(*river.Workers) error {
	return func(ws *river.Workers) error { return river.AddWorkerSafely(ws, &Worker{s: s}) }
}

// PeriodicJob is the schedule to pass to jobs.Deps.Periodic.
func PeriodicJob() *river.PeriodicJob {
	return river.NewPeriodicJob(
		river.PeriodicInterval(runEvery),
		func() (river.JobArgs, *river.InsertOpts) { return Args{}, nil },
		&river.PeriodicJobOpts{ID: "store.logos", RunOnStart: true},
	)
}

// ImporterFetcher adapts the importer's hardened fetcher.
type ImporterFetcher struct{ F *importer.Fetcher }

// FetchPage gets an HTML page.
func (f ImporterFetcher) FetchPage(ctx context.Context, raw string) ([]byte, *url.URL, error) {
	p, _, err := f.F.FetchPage(ctx, raw)
	return p.Body, p.URL, err
}

// FetchJSON gets a JSON reply.
func (f ImporterFetcher) FetchJSON(ctx context.Context, raw string) ([]byte, error) {
	p, _, err := f.F.FetchJSON(ctx, raw)
	return p.Body, err
}

// FetchImage gets a JPEG, PNG or WebP image.
func (f ImporterFetcher) FetchImage(ctx context.Context, raw string) ([]byte, error) {
	p, _, err := f.F.FetchImage(ctx, raw)
	return p.Body, err
}
