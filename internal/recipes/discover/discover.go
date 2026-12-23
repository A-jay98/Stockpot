// Package discover brings in recipes from free recipe sources. A daily job
// keeps a copy of each source's recipes, which everyone can browse (All
// recipes), and offers each household a few new ones a week that suit its
// kitchen. None of them are in a library until saved, which makes an ordinary
// recipe (recipe.create).
//
// Matching against the kitchen happens here: nothing about a household is
// ever sent to a source.
package discover

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/media"
	"github.com/a-jay98/stockpot/internal/recipes"
	"github.com/a-jay98/stockpot/internal/settings"
)

// Settings (Admin → Recipes).
var (
	SettingSources = settings.Define(settings.Def[string]{
		Key:         "discover.sources",
		Default:     SourceTheMealDB,
		Validate:    validSources,
		Description: "Where Discover gets new recipes, comma separated: themealdb (needs discover.themealdb_key). Empty: no new recipes.",
	})
	SettingPerWeek = settings.Define(settings.Def[int]{
		Key:         "discover.per_week",
		Default:     3,
		Validate:    settings.Between(0, 14),
		Description: "New recipes a week for each family's Discover section. 0: none; All recipes stays.",
	})
	SettingMealDBKey = settings.Define(settings.Def[string]{
		Key:         "discover.themealdb_key",
		Secret:      true,
		Description: "TheMealDB API key. A released app needs a supporter key (£10 once, themealdb.com). The shared test key is 1: development and personal projects only. Empty: TheMealDB is off.",
	})
)

func validSources(s string) error {
	for _, n := range splitSources(s) {
		if n != SourceTheMealDB {
			return fmt.Errorf("unknown source %q (known: %s)", n, SourceTheMealDB)
		}
	}
	return nil
}

func splitSources(s string) []string {
	var out []string
	for _, n := range strings.Split(s, ",") {
		if n = strings.TrimSpace(n); n != "" {
			out = append(out, n)
		}
	}
	return out
}

// Tuning that is not a setting.
const (
	runEvery     = 24 * time.Hour
	refreshEvery = 7 * 24 * time.Hour
	// The job runs daily, a little early or late: without the slack a weekly
	// batch would slip to every eighth day.
	slack = 12 * time.Hour
	// maxList caps the Discover page; older picks drop off.
	maxList = 40
	// maxPhotoFails in a row look like a fault at the source: stop asking.
	maxPhotoFails = 5
	// minMatch is the lowest match confidence kept: a wrong "you have this"
	// is worse than none.
	minMatch = resolve.ConfBroad
)

// ErrNotFound means there is no such recipe, or (Dismiss) the household was
// never offered it.
var ErrNotFound = errors.New("discover: recipe not found")

// Line is an ingredient line of a source recipe.
type Line struct {
	Raw          string     `json:"raw"`
	Name         string     `json:"name"`
	IngredientID *uuid.UUID `json:"ingredient_id,omitempty"`
	// Confidence is set on converted lines. Below minMatch the ingredient is
	// only the nearest kind: fine for an icon, not for "you have this".
	Confidence *float32 `json:"match_confidence,omitempty"`
}

// match is the ingredient the line asks for, if that is certain enough.
func (l Line) match() *uuid.UUID {
	if l.Confidence != nil && *l.Confidence < minMatch {
		return nil
	}
	return l.IngredientID
}

// Recipe is a source's recipe.
type Recipe struct {
	SourceID, Title, Category, Area string
	Tags                            []string
	Lines                           []Line
	Steps                           []recipes.Step
	// PageURL is the recipe's page at the source, linked as its credit;
	// OriginURL is where the source got it, if it says.
	PageURL, OriginURL, ImageURL string
}

func (r Recipe) raws() []string {
	out := make([]string, len(r.Lines))
	for i, l := range r.Lines {
		out[i] = l.Raw
	}
	return out
}

// Source is a place recipes come from.
type Source interface {
	Name() string
	// Ready reports whether it is configured (has its key).
	Ready() bool
	// All returns every recipe it has.
	All(ctx context.Context) ([]Recipe, error)
}

// Deps are what the service needs.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	Resolver catalog.Resolver
	Sources  []Source
	// FetchImage gets a source's photo.
	FetchImage func(ctx context.Context, url string) ([]byte, error)
	// PhotoPause is the wait between two photos.
	PhotoPause time.Duration
	Media      *media.Service
	// LLM converts recipes to our format; nil leaves them as they are.
	LLM LLM
	// Writer updates saved copies once their recipe is converted.
	Writer recipes.Writer
	Logger *slog.Logger
	Now    func() time.Time
}

// Service keeps the source copies and the picks.
type Service struct {
	d      Deps
	client *jobs.Client
}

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

// active are the sources that are turned on and configured.
func (s *Service) active() []Source {
	on := splitSources(SettingSources.Get(s.d.Settings))
	var out []Source
	for _, src := range s.d.Sources {
		if slices.Contains(on, src.Name()) && src.Ready() {
			out = append(out, src)
		}
	}
	return out
}

// Run refreshes sources that are due, gives every household whose week is up
// new picks, and stores missing photos. A failing source doesn't stop the
// picks: the copy we have still works.
func (s *Service) Run(ctx context.Context) error {
	perWeek := SettingPerWeek.Get(s.d.Settings)
	srcs := s.active()
	if len(srcs) == 0 {
		return nil
	}
	var errs []error
	names := make([]string, 0, len(srcs))
	for _, src := range srcs {
		names = append(names, src.Name())
		if err := s.refresh(ctx, src); err != nil {
			s.d.Logger.WarnContext(ctx, "discover: refresh failed", "source", src.Name(), "err", err)
			if !errors.Is(err, ErrBadKey) {
				errs = append(errs, fmt.Errorf("refresh %s: %w", src.Name(), err))
			}
		}
	}
	if perWeek > 0 {
		errs = append(errs, s.pickAll(ctx, names, perWeek))
	}
	return errors.Join(append(errs, s.covers(ctx, names))...)
}

// pickAll gives every household whose week is up new picks.
func (s *Service) pickAll(ctx context.Context, sources []string, perWeek int) error {
	rows, err := s.d.Pool.Query(ctx, `SELECT h.id FROM household h
		WHERE h.disabled_at IS NULL AND EXISTS (SELECT 1 FROM membership m WHERE m.household_id = h.id)
		  AND NOT EXISTS (SELECT 1 FROM discover_pick p WHERE p.household_id = h.id AND p.picked_at > $1)`,
		s.d.Now().Add(slack-refreshEvery))
	if err != nil {
		return err
	}
	due, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return err
	}
	var errs []error
	for _, hh := range due {
		n, err := s.pick(ctx, hh, sources, perWeek)
		if err != nil {
			errs = append(errs, fmt.Errorf("pick for %s: %w", hh, err))
			continue
		}
		s.d.Logger.InfoContext(ctx, "discover: picked recipes", "household", hh, "picked", n)
	}
	return errors.Join(errs...)
}

// refresh replaces our copy of a source when it is a week old.
func (s *Service) refresh(ctx context.Context, src Source) error {
	var last *time.Time
	err := s.d.Pool.QueryRow(ctx, `SELECT refreshed_at FROM discover_source WHERE source = $1`, src.Name()).Scan(&last)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	now := s.d.Now()
	if last != nil && now.Sub(*last) < refreshEvery-slack {
		return nil
	}
	all, err := src.All(ctx)
	if err == nil && len(all) == 0 {
		err = fmt.Errorf("%w: it returned no recipes", ErrSource)
	}
	if err == nil {
		err = s.store(ctx, src.Name(), all)
	}
	if err != nil {
		if _, dberr := s.d.Pool.Exec(ctx, `INSERT INTO discover_source (source, checked_at, error) VALUES ($1, $2, $3)
			ON CONFLICT (source) DO UPDATE SET checked_at = excluded.checked_at, error = excluded.error`,
			src.Name(), now, err.Error()); dberr != nil {
			return errors.Join(err, dberr)
		}
		return err
	}
	return nil
}

// sameContent: a refresh brought the same recipe, so its conversion stands.
const sameContent = `(d.title = excluded.title AND d.steps = excluded.steps
	AND jsonb_path_query_array(d.lines, '$[*].raw') = jsonb_path_query_array(excluded.lines, '$[*].raw'))`

// store upserts a source's recipes and drops the ones it no longer has
// (recipes are taken down on request), unless most of them went missing,
// which looks like a fault at the source.
func (s *Service) store(ctx context.Context, source string, all []Recipe) error {
	return pgx.BeginFunc(ctx, s.d.Pool, func(tx pgx.Tx) error {
		matched := map[string]*uuid.UUID{} // sources reuse a small set of names
		ids := make([]string, 0, len(all))
		for _, r := range all {
			for i, l := range r.Lines {
				id, ok := matched[l.Name]
				if !ok {
					m, err := s.d.Resolver.Resolve(ctx, tx, uuid.Nil, l.Name, nil)
					if err != nil {
						return err
					}
					if m != nil && m.Confidence >= minMatch {
						id = &m.IngredientID
					}
					matched[l.Name] = id
				}
				r.Lines[i].IngredientID = id
			}
			ls, err := json.Marshal(r.Lines)
			if err != nil {
				return err
			}
			steps, err := json.Marshal(r.Steps)
			if err != nil {
				return err
			}
			tags := r.Tags
			if tags == nil {
				tags = []string{}
			}
			if _, err := tx.Exec(ctx, `INSERT INTO discover_recipe AS d (id, source, source_id, title, category, area, tags, lines, steps, page_url, origin_url, image_url)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, nullif($11, ''), nullif($12, ''))
				ON CONFLICT (source, source_id) DO UPDATE SET title = excluded.title, category = excluded.category, area = excluded.area,
					tags = excluded.tags, lines = excluded.lines, steps = excluded.steps, page_url = excluded.page_url,
					origin_url = excluded.origin_url, image_url = excluded.image_url,
					cover_blob = CASE WHEN d.image_url IS NOT DISTINCT FROM excluded.image_url THEN d.cover_blob END,
					servings = CASE WHEN `+sameContent+` THEN d.servings END,
					total_minutes = CASE WHEN `+sameContent+` THEN d.total_minutes END,
					conv_lines = CASE WHEN `+sameContent+` THEN d.conv_lines END,
					conv_steps = CASE WHEN `+sameContent+` THEN d.conv_steps END,
					converted_at = CASE WHEN `+sameContent+` THEN d.converted_at END,
					convert_attempts = CASE WHEN `+sameContent+` THEN d.convert_attempts ELSE 0 END`,
				uuid.Must(uuid.NewV7()), source, r.SourceID, r.Title, r.Category, r.Area, tags, ls, steps, r.PageURL, r.OriginURL, r.ImageURL); err != nil {
				return fmt.Errorf("store %s %s: %w", source, r.SourceID, err)
			}
			ids = append(ids, r.SourceID)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM discover_recipe WHERE source = $1 AND NOT (source_id = ANY ($2))
			AND (SELECT count(*) FROM discover_recipe WHERE source = $1) < 2 * $3::int`, source, ids, len(ids)); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO discover_source (source, refreshed_at, checked_at) VALUES ($1, $2, $2)
			ON CONFLICT (source) DO UPDATE SET refreshed_at = excluded.refreshed_at, checked_at = excluded.checked_at, error = NULL`,
			source, s.d.Now())
		return err
	})
}

// covers stores the photos we don't have yet, offered recipes first. The first
// run after a source is turned on fetches them all, one by one; a photo that
// can't be fetched is tried again on the next runs and its recipe shows
// without it meanwhile.
func (s *Service) covers(ctx context.Context, sources []string) error {
	rows, err := s.d.Pool.Query(ctx, `SELECT d.id, d.image_url FROM discover_recipe d
		WHERE d.source = ANY ($1) AND d.image_url IS NOT NULL AND d.cover_blob IS NULL
		ORDER BY EXISTS (SELECT 1 FROM discover_pick p WHERE p.recipe_id = d.id AND p.dismissed_at IS NULL) DESC, random()`, sources)
	if err != nil {
		return err
	}
	type want struct {
		ID    uuid.UUID
		Image string
	}
	wants, err := pgx.CollectRows(rows, pgx.RowToStructByPos[want])
	if err != nil {
		return err
	}
	stored, failed := 0, 0 // failed in a row
	for i, w := range wants {
		if i > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(s.d.PhotoPause):
			}
		}
		if err := s.cover(ctx, w.ID, w.Image); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			s.d.Logger.WarnContext(ctx, "discover: no photo", "recipe", w.ID, "err", err)
			if failed++; failed == maxPhotoFails {
				s.d.Logger.WarnContext(ctx, "discover: photos put off to the next run", "left", len(wants)-i-1)
				break
			}
			continue
		}
		failed = 0
		stored++
	}
	if stored > 0 {
		s.d.Logger.InfoContext(ctx, "discover: stored photos", "stored", stored, "wanted", len(wants))
	}
	return nil
}

func (s *Service) cover(ctx context.Context, recipe uuid.UUID, image string) error {
	data, err := s.d.FetchImage(ctx, image)
	if err != nil {
		return err
	}
	info, err := s.d.Media.UploadShared(ctx, http.DetectContentType(data), bytes.NewReader(data))
	if err != nil {
		return err
	}
	_, err = s.d.Pool.Exec(ctx, `UPDATE discover_recipe SET cover_blob = $2 WHERE id = $1`, recipe, string(info.Ref))
	return err
}

// Args is the periodic job.
type Args struct{}

// Kind names the job in River's tables.
func (Args) Kind() string { return "recipes.discover" }

// InsertOpts allows one run at a time.
func (Args) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		MaxAttempts: 4,
		UniqueOpts:  river.UniqueOpts{ByState: []rivertype.JobState{rivertype.JobStateAvailable, rivertype.JobStateRunning, rivertype.JobStateRetryable, rivertype.JobStateScheduled, rivertype.JobStatePending}},
	}
}

// Worker runs the job.
type Worker struct {
	river.WorkerDefaults[Args]
	s *Service
}

// Timeout bounds one run.
func (*Worker) Timeout(*river.Job[Args]) time.Duration { return 45 * time.Minute }

// Work does one run.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error { return w.s.Run(ctx) }

// Registrar adds the workers to a jobs.Deps.
func (s *Service) Registrar() func(*river.Workers) error {
	return func(ws *river.Workers) error {
		return errors.Join(river.AddWorkerSafely(ws, &Worker{s: s}), river.AddWorkerSafely(ws, &ConvertWorker{s: s}))
	}
}

// PeriodicJob is the schedule to pass to jobs.Deps.Periodic. It also runs at
// start, so restarts can't keep pushing the next run back; a run that isn't
// due does nothing.
func PeriodicJob() *river.PeriodicJob {
	return river.NewPeriodicJob(
		river.PeriodicInterval(runEvery),
		func() (river.JobArgs, *river.InsertOpts) { return Args{}, nil },
		&river.PeriodicJobOpts{ID: "recipes.discover", RunOnStart: true},
	)
}

// Attach gives the service the job client RunNow uses.
func (s *Service) Attach(client *jobs.Client) { s.client = client }

// RunNow queues a run (Admin → Recipes → Check now), audited. It adds
// recipes only for families that are due, and converts some more recipes.
func (s *Service) RunNow(ctx context.Context) error {
	if s.client == nil {
		return errors.New("discover: not attached to the job client")
	}
	return pgx.BeginFunc(ctx, s.d.Pool, func(tx pgx.Tx) error {
		if _, err := s.client.InsertTx(ctx, tx, Args{}, nil); err != nil {
			return fmt.Errorf("queue discover run: %w", err)
		}
		if _, err := s.client.InsertTx(ctx, tx, ConvertArgs{}, nil); err != nil {
			return fmt.Errorf("queue discover conversion: %w", err)
		}
		return audit.Record(ctx, tx, "recipe.discover.run", audit.Target{Type: "recipes", ID: "discover"}, nil, nil)
	})
}
