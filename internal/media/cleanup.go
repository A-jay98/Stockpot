package media

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/db/dbq"
	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/settings"
)

// Settings, edited on Admin → Photos.
var (
	FlagCleanup = settings.Define(settings.Def[bool]{
		Key:         "flag.photo_cleanup",
		Default:     true,
		Description: "Delete stored photos nothing has used for retention.unused_photo_days. Off: the daily check still counts them but deletes nothing.",
	})
	SettingUnusedDays = settings.Define(settings.Def[int]{
		Key:     "retention.unused_photo_days",
		Default: 30,
		// At least a week: a phone may upload a photo and go offline before it
		// sends the change that uses it.
		Validate:    settings.Between(7, 3650),
		Description: "Days a photo must go unused before it is deleted for good.",
	})
)

// use is a place that refers to stored photos.
type use struct {
	// name is the use as Admin → Photos lists it.
	name string
	// columns are the table columns sql reads (a test checks that every column
	// holding photo refs is in some use).
	columns []string
	// sql selects every ref in use, in a column called ref.
	sql string
}

// uses are all places that keep a photo alive, for any household. A feature
// that stores refs somewhere new MUST add it here, or its photos are deleted.
// Rows soft-deleted for good (nothing undeletes them) don't count.
var uses = []use{
	{"Recipes", []string{"recipe.cover_blob", "recipe_photo.blob_ref"}, `
		SELECT cover_blob AS ref FROM recipe WHERE deleted_at IS NULL AND cover_blob IS NOT NULL
		UNION ALL SELECT blob_ref FROM recipe_photo WHERE deleted_at IS NULL`},
	{"Recipe imports", []string{"recipe_import.blob_refs", "recipe_import_detail.frame_refs"}, `
		SELECT unnest(blob_refs) AS ref FROM recipe_import WHERE deleted_at IS NULL
		UNION ALL SELECT unnest(frame_refs) FROM recipe_import_detail`},
	{"Discover and All recipes", []string{"discover_recipe.cover_blob"}, `
		SELECT cover_blob AS ref FROM discover_recipe WHERE cover_blob IS NOT NULL`},
	{"Receipts", []string{"capture.blob_refs"}, `
		SELECT unnest(blob_refs) AS ref FROM capture WHERE deleted_at IS NULL`},
	// barcode_info caches product database answers; a scan shows its picture.
	{"Products and barcodes", []string{"product.image_blob", "barcode_info.image_ref"}, `
		SELECT image_blob AS ref FROM product WHERE deleted_at IS NULL AND image_blob IS NOT NULL
		UNION ALL SELECT image_ref FROM barcode_info WHERE image_ref IS NOT NULL`},
	{"Store logos", []string{"store.logo_blob"}, `
		SELECT logo_blob AS ref FROM store WHERE deleted_at IS NULL AND logo_blob IS NOT NULL`},
}

// inUse answers whether anything uses ref $1.
var inUse = func() string {
	parts := make([]string, len(uses))
	for i, u := range uses {
		parts[i] = u.sql
	}
	return `SELECT EXISTS (SELECT 1 FROM (` + strings.Join(parts, " UNION ALL ") + `) u WHERE u.ref = $1)`
}()

// The cleanup and everything that stores or starts using a photo meet on an
// advisory lock per ref, held to the end of the transaction: users share it,
// a deletion needs it alone (and never waits for it).
const lockKey = `hashtextextended('blob:' || $1, 0)`

// hold keeps ref from being deleted until q's transaction ends, and restarts
// its time unused.
func hold(ctx context.Context, q dbq.DBTX, ref string) error {
	if _, err := q.Exec(ctx, `SELECT pg_advisory_xact_lock_shared(`+lockKey+`)`, ref); err != nil {
		return err
	}
	_, err := q.Exec(ctx, `DELETE FROM blob_unused WHERE ref = $1`, ref)
	return err
}

func tryLock(ctx context.Context, tx pgx.Tx, ref string) (ok bool, err error) {
	err = tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(`+lockKey+`)`, ref).Scan(&ok)
	return ok, err
}

func exists(ctx context.Context, tx pgx.Tx, sql string, args ...any) (ok bool, err error) {
	err = tx.QueryRow(ctx, sql, args...).Scan(&ok)
	return ok, err
}

const (
	hasReader  = `SELECT EXISTS (SELECT 1 FROM blob_owner WHERE ref = $1) OR EXISTS (SELECT 1 FROM blob_shared WHERE ref = $1)`
	isThumb    = `SELECT EXISTS (SELECT 1 FROM blob_variant WHERE variant_ref = $1)`
	longUnused = `SELECT EXISTS (SELECT 1 FROM blob_unused WHERE ref = $1 AND since <= $2)`
)

// Release drops household hh's hold on a photo it is done with, without
// waiting for the cleanup, and deletes the photo when no one else has it. A
// photo anything still uses stays.
func (s *Service) Release(ctx context.Context, hh uuid.UUID, ref blob.Ref) error {
	_, err := s.purge(ctx, string(ref), func(tx pgx.Tx) (bool, error) {
		if _, err := tx.Exec(ctx, `DELETE FROM blob_owner WHERE ref = $1 AND household_id = $2`, string(ref), hh); err != nil {
			return false, err
		}
		held, err := exists(ctx, tx, hasReader, string(ref))
		return !held, err
	})
	return err
}

// Discard deletes bytes the server stored for itself (never uploaded for a
// household, e.g. a reel's frames), unless they turn out to be used.
func (s *Service) Discard(ctx context.Context, ref blob.Ref) error {
	_, err := s.purge(ctx, string(ref), func(tx pgx.Tx) (bool, error) {
		held, err := exists(ctx, tx, hasReader, string(ref))
		return !held, err
	})
	return err
}

// purge deletes ref for good (records, thumbnails, bytes) if nothing uses it
// and ok agrees, and returns the refs whose bytes it deleted. ok runs inside
// the transaction; what it changes is kept even when it says no. A ref
// someone is using right now is left for the next cleanup.
func (s *Service) purge(ctx context.Context, ref string, ok func(pgx.Tx) (bool, error)) ([]string, error) {
	var gone []string
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if free, err := tryLock(ctx, tx, ref); err != nil || !free {
			return err
		}
		// Statements after the lock see everything committed by its last holders.
		for _, keep := range []string{inUse, isThumb} {
			if yes, err := exists(ctx, tx, keep, ref); err != nil || yes {
				return err
			}
		}
		if yes, err := ok(tx); err != nil || !yes {
			return err
		}
		for _, table := range []string{"blob_owner", "blob_shared", "blob_unused"} {
			if _, err := tx.Exec(ctx, `DELETE FROM `+table+` WHERE ref = $1`, ref); err != nil {
				return err
			}
		}
		rows, err := tx.Query(ctx, `DELETE FROM blob_variant WHERE ref = $1 RETURNING variant_ref`, ref)
		if err != nil {
			return err
		}
		thumbs, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		files := []string{ref}
		for _, t := range thumbs {
			// The same bytes may also be a photo of their own, or another
			// photo's thumbnail.
			free, err := tryLock(ctx, tx, t)
			if err != nil {
				return err
			}
			for _, keep := range []string{hasReader, isThumb, inUse} {
				if !free {
					break
				}
				yes, err := exists(ctx, tx, keep, t)
				if err != nil {
					return err
				}
				free = !yes
			}
			if free {
				files = append(files, t)
			}
		}
		// Before the commit, which lets go of the locks: an upload of the same
		// bytes must come after this, not be deleted by it.
		for _, f := range files {
			if err := s.store.Delete(ctx, blob.Ref(f)); err != nil {
				return err
			}
			gone = append(gone, f)
		}
		return nil
	})
	if err != nil {
		return gone, fmt.Errorf("delete photo %s: %w", ref, err)
	}
	return gone, nil
}

// UseCount is how many photos one use keeps, and their size without
// thumbnails.
type UseCount struct {
	Use    string `json:"use"`
	Photos int64  `json:"photos"`
	Bytes  int64  `json:"bytes"`
}

// CleanupRun is what one run found and did.
type CleanupRun struct {
	ID                    uuid.UUID
	StartedAt, FinishedAt time.Time
	// Stored counts every file, thumbnails included.
	StoredFiles, StoredBytes int64
	// Unused photos are waiting to be deleted; bytes include their thumbnails.
	UnusedPhotos, UnusedBytes int64
	Deleted, FreedBytes       int64
	Uses                      []UseCount
	Error                     *string
}

// CleanupStatus is Admin → Photos.
type CleanupStatus struct {
	Enabled   bool
	GraceDays int
	// NextDeleteAt is when the photo unused the longest is due; nil when none
	// waits or the cleanup is off.
	NextDeleteAt *time.Time
	Runs         []CleanupRun // newest first
}

// Cleaner deletes stored photos nothing uses any more (docs/blobs.md).
type Cleaner struct {
	Photos   *Service
	Settings *settings.Store
	// Now is replaceable in tests; nil is time.Now.
	Now func() time.Time

	client *jobs.Client
}

func (c *Cleaner) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// keepRuns is how many run records are kept.
const keepRuns = 100

// Run notes which photos are unused and, when flag.photo_cleanup is on,
// deletes those unused for long enough. The outcome is recorded, errors too.
func (c *Cleaner) Run(ctx context.Context) (CleanupRun, error) {
	r := CleanupRun{ID: uuid.Must(uuid.NewV7()), StartedAt: c.now(), Uses: []UseCount{}}
	err := c.run(ctx, &r)
	r.FinishedAt = c.now()
	if err != nil {
		msg := err.Error()
		r.Error = &msg
	}
	// The run's own context may be cancelled (shutdown): record anyway.
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	return r, errors.Join(err, c.record(rctx, r))
}

func (c *Cleaner) record(ctx context.Context, r CleanupRun) error {
	return pgx.BeginFunc(ctx, c.Photos.pool, func(tx pgx.Tx) error {
		counts, err := json.Marshal(r.Uses)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO photo_cleanup_run
				(id, started_at, finished_at, stored_files, stored_bytes, unused_photos, unused_bytes, deleted, freed_bytes, uses, error)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
			r.ID, r.StartedAt, r.FinishedAt, r.StoredFiles, r.StoredBytes, r.UnusedPhotos, r.UnusedBytes, r.Deleted, r.FreedBytes, counts, r.Error); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM photo_cleanup_run WHERE id IN
			(SELECT id FROM photo_cleanup_run ORDER BY started_at DESC OFFSET $1)`, keepRuns); err != nil {
			return err
		}
		if r.Deleted == 0 {
			return nil
		}
		return audit.Record(ctx, tx, "photos.cleanup", audit.Target{Type: "photo_cleanup", ID: r.ID.String()}, nil,
			map[string]any{"deleted": r.Deleted, "freedBytes": r.FreedBytes})
	})
}

func (c *Cleaner) run(ctx context.Context, r *CleanupRun) error {
	pool := c.Photos.pool
	sizes := map[string]int64{} // every stored file
	if err := c.Photos.store.Walk(ctx, func(ref blob.Ref, size int64) error {
		sizes[string(ref)] = size
		r.StoredFiles++
		r.StoredBytes += size
		return nil
	}); err != nil {
		return err
	}

	// Anything known about a ref makes it a candidate: bytes without records
	// (a deleted household) and records without bytes go too.
	unused := map[string]bool{}
	for ref := range sizes {
		unused[ref] = true
	}
	known, err := c.refs(ctx, `SELECT ref FROM blob_owner UNION SELECT ref FROM blob_shared UNION SELECT ref FROM blob_variant`)
	if err != nil {
		return err
	}
	for _, ref := range known {
		unused[ref] = true
	}
	for _, u := range uses {
		refs, err := c.refs(ctx, `SELECT DISTINCT ref FROM (`+u.sql+`) u`)
		if err != nil {
			return fmt.Errorf("%s: %w", u.name, err)
		}
		n := UseCount{Use: u.name, Photos: int64(len(refs))}
		for _, ref := range refs {
			delete(unused, ref)
			n.Bytes += sizes[ref]
		}
		r.Uses = append(r.Uses, n)
	}
	// A thumbnail goes with its photo.
	thumbs := map[string][]string{}
	rows, err := pool.Query(ctx, `SELECT ref, variant_ref FROM blob_variant`)
	if err != nil {
		return err
	}
	var ref, thumb string
	if _, err := pgx.ForEachRow(rows, []any{&ref, &thumb}, func() error {
		thumbs[ref] = append(thumbs[ref], thumb)
		delete(unused, thumb)
		return nil
	}); err != nil {
		return err
	}

	refs := make([]string, 0, len(unused))
	for ref := range unused {
		refs = append(refs, ref)
	}
	slices.Sort(refs)
	if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM blob_unused WHERE ref <> ALL ($1)`, refs); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO blob_unused (ref, since) SELECT unnest($1::text[]), $2 ON CONFLICT (ref) DO NOTHING`, refs, r.StartedAt)
		return err
	}); err != nil {
		return err
	}
	for _, ref := range refs {
		r.UnusedPhotos++
		r.UnusedBytes += sizes[ref]
		for _, t := range thumbs[ref] {
			r.UnusedBytes += sizes[t]
		}
	}
	if !FlagCleanup.Get(c.Settings) {
		return nil
	}

	before := r.StartedAt.AddDate(0, 0, -SettingUnusedDays.Get(c.Settings))
	due, err := c.refs(ctx, `SELECT ref FROM blob_unused WHERE since <= $1 ORDER BY since, ref`, before)
	if err != nil {
		return err
	}
	var errs []error
	for _, ref := range due {
		if err := ctx.Err(); err != nil {
			return errors.Join(append(errs, err)...)
		}
		gone, err := c.Photos.purge(ctx, ref, func(tx pgx.Tx) (bool, error) {
			return exists(ctx, tx, longUnused, ref, before)
		})
		if err != nil { // one bad file must not keep the others
			errs = append(errs, err)
			continue
		}
		if len(gone) == 0 {
			continue // used again since, or in use right now
		}
		var freed int64
		for _, f := range gone {
			freed += sizes[f]
			if _, ok := sizes[f]; ok {
				r.StoredFiles--
			}
		}
		r.Deleted++
		r.FreedBytes += freed
		r.StoredBytes -= freed
		r.UnusedPhotos--
		r.UnusedBytes -= freed
		slog.InfoContext(ctx, "deleted unused photo", "ref", ref, "bytes", freed)
	}
	return errors.Join(errs...)
}

func (c *Cleaner) refs(ctx context.Context, sql string, args ...any) ([]string, error) {
	rows, err := c.Photos.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// Status gathers Admin → Photos.
func (c *Cleaner) Status(ctx context.Context) (CleanupStatus, error) {
	st := CleanupStatus{Enabled: FlagCleanup.Get(c.Settings), GraceDays: SettingUnusedDays.Get(c.Settings)}
	if st.Enabled {
		var oldest *time.Time
		if err := c.Photos.pool.QueryRow(ctx, `SELECT min(since) FROM blob_unused`).Scan(&oldest); err != nil {
			return st, err
		}
		if oldest != nil {
			at := oldest.AddDate(0, 0, st.GraceDays)
			st.NextDeleteAt = &at
		}
	}
	rows, err := c.Photos.pool.Query(ctx, `SELECT id, started_at, finished_at, stored_files, stored_bytes, unused_photos, unused_bytes, deleted, freed_bytes, uses, error
		FROM photo_cleanup_run ORDER BY started_at DESC LIMIT 20`)
	if err != nil {
		return st, err
	}
	st.Runs, err = pgx.CollectRows(rows, pgx.RowToStructByPos[CleanupRun])
	return st, err
}

// RunNow queues a run ("Check now"), audited.
func (c *Cleaner) RunNow(ctx context.Context) error {
	if c.client == nil {
		return errors.New("photo cleanup: not attached to the job client")
	}
	return pgx.BeginFunc(ctx, c.Photos.pool, func(tx pgx.Tx) error {
		if _, err := c.client.InsertTx(ctx, tx, CleanupArgs{}, nil); err != nil {
			return fmt.Errorf("queue photo cleanup: %w", err)
		}
		return audit.Record(ctx, tx, "photos.cleanup.run", audit.Target{Type: "photo_cleanup", ID: "now"}, nil, nil)
	})
}

// Attach gives the cleaner the job client RunNow enqueues on.
func (c *Cleaner) Attach(client *jobs.Client) { c.client = client }

// CleanupArgs is the daily job.
type CleanupArgs struct{}

// Kind names the job in River's tables.
func (CleanupArgs) Kind() string { return "photos.cleanup" }

// InsertOpts allows one run at a time.
func (CleanupArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		MaxAttempts: 3,
		UniqueOpts:  river.UniqueOpts{ByState: []rivertype.JobState{rivertype.JobStateAvailable, rivertype.JobStateRunning, rivertype.JobStateRetryable, rivertype.JobStateScheduled, rivertype.JobStatePending}},
	}
}

// CleanupWorker runs the job.
type CleanupWorker struct {
	river.WorkerDefaults[CleanupArgs]
	c *Cleaner
}

// Timeout bounds one run; what is left waits for the next.
func (*CleanupWorker) Timeout(*river.Job[CleanupArgs]) time.Duration { return 30 * time.Minute }

// Work runs the cleanup.
func (w *CleanupWorker) Work(ctx context.Context, _ *river.Job[CleanupArgs]) error {
	_, err := w.c.Run(ctx)
	return err
}

// Registrar adds the worker to a jobs.Deps.
func (c *Cleaner) Registrar() func(*river.Workers) error {
	return func(ws *river.Workers) error { return river.AddWorkerSafely(ws, &CleanupWorker{c: c}) }
}

// CleanupJob is the schedule to pass to jobs.Deps.Periodic.
func CleanupJob() *river.PeriodicJob {
	return river.NewPeriodicJob(
		river.PeriodicInterval(24*time.Hour),
		func() (river.JobArgs, *river.InsertOpts) { return CleanupArgs{}, nil },
		&river.PeriodicJobOpts{ID: "photos.cleanup", RunOnStart: true},
	)
}
