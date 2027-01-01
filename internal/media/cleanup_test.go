package media

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/testdb"
)

type cleanEnv struct {
	*Cleaner
	pool  *pgxpool.Pool
	store *settings.Store
	hh    uuid.UUID
	clock time.Time
	n     int
}

func newCleanEnv(t *testing.T) *cleanEnv {
	t.Helper()
	pool := testdb.New(t)
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	blobs, err := blob.NewFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e := &cleanEnv{pool: pool, store: store, clock: time.Date(2027, 1, 1, 4, 0, 0, 0, time.UTC)}
	e.Cleaner = &Cleaner{Photos: New(pool, blobs), Settings: store, Now: func() time.Time { return e.clock }}
	e.hh = e.household(t)
	return e
}

func (e *cleanEnv) household(t *testing.T) (id uuid.UUID) {
	t.Helper()
	if err := e.pool.QueryRow(t.Context(), `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Home') RETURNING id`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// picture returns a new, distinct PNG.
func (e *cleanEnv) picture(t *testing.T) []byte {
	t.Helper()
	e.n++
	img := image.NewNRGBA(image.Rect(0, 0, 300, 8))
	for x := range 300 {
		img.Set(x, 0, color.NRGBA{uint8(e.n), uint8(x), 0, 255})
	}
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func (e *cleanEnv) uploadBytes(t *testing.T, hh uuid.UUID, data []byte) string {
	t.Helper()
	info, err := e.Photos.UploadFor(t.Context(), hh, "image/png", bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return string(info.Ref)
}

func (e *cleanEnv) upload(t *testing.T) string {
	t.Helper()
	return e.uploadBytes(t, e.hh, e.picture(t))
}

func (e *cleanEnv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

// after moves the clock and runs the cleanup.
func (e *cleanEnv) after(t *testing.T, days int) CleanupRun {
	t.Helper()
	e.clock = e.clock.AddDate(0, 0, days)
	r, err := e.Run(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (e *cleanEnv) stored(t *testing.T, ref string) bool {
	t.Helper()
	f, err := e.Photos.store.Open(t.Context(), blob.Ref(ref))
	if errors.Is(err, blob.ErrNotFound) {
		return false
	}
	if err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	return true
}

// Every column that can hold a photo ref must be in uses, or the cleanup
// deletes photos that are in use. If this fails for your new column, add it to
// uses in cleanup.go (and to TestCleanupKeepsEveryUse), or to other below when
// it holds no refs.
func TestUsesCoverEveryRefColumn(t *testing.T) {
	pool := testdb.New(t)
	rows, err := pool.Query(t.Context(), `SELECT table_name || '.' || column_name FROM information_schema.columns
		WHERE table_schema = 'public' AND data_type IN ('text', 'ARRAY', 'json', 'jsonb')
		AND column_name ~ '(blob|photo|image|picture|frame|cover|logo|thumb|avatar|screenshot|(^|_)refs?$)'`)
	if err != nil {
		t.Fatal(err)
	}
	columns, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	other := []string{
		"blob_owner.ref", "blob_shared.ref", "blob_variant.ref", "blob_variant.variant_ref", "blob_unused.ref",
		"barcode_info.image_url", "discover_recipe.image_url", "store.logo_source", "store.logo_state",
	}
	var covered []string
	for _, u := range uses {
		covered = append(covered, u.columns...)
	}
	for _, c := range columns {
		if !slices.Contains(covered, c) && !slices.Contains(other, c) {
			t.Errorf("%s may hold photo refs but is not in uses", c)
		}
	}
	for _, c := range covered {
		if !slices.Contains(columns, c) {
			t.Errorf("uses names %s, which does not exist", c)
		}
	}
}

func TestCleanupKeepsEveryUse(t *testing.T) {
	e := newCleanEnv(t)
	recipe, capture, imp := uuid.New(), uuid.New(), uuid.New()
	insert := map[string]func(ref string){
		"recipe.cover_blob": func(ref string) {
			e.exec(t, `INSERT INTO recipe (id, household_id, title, cover_blob) VALUES ($1, $2, 'Soup', $3)`, recipe, e.hh, ref)
		},
		"recipe_photo.blob_ref": func(ref string) {
			e.exec(t, `INSERT INTO recipe_photo (id, household_id, recipe_id, blob_ref) VALUES (gen_random_uuid(), $1, $2, $3)`, e.hh, recipe, ref)
		},
		"recipe_import.blob_refs": func(ref string) {
			e.exec(t, `INSERT INTO recipe_import (id, household_id, kind, blob_refs) VALUES ($1, $2, 'photo', ARRAY['x', $3])`, imp, e.hh, ref)
		},
		"recipe_import_detail.frame_refs": func(ref string) {
			e.exec(t, `INSERT INTO recipe_import_detail (import_id, frame_refs) VALUES ($1, ARRAY[$2])`, imp, ref)
		},
		"discover_recipe.cover_blob": func(ref string) {
			e.exec(t, `INSERT INTO discover_recipe (id, source, source_id, title, lines, steps, page_url, cover_blob)
				VALUES (gen_random_uuid(), 's', '1', 'Pie', '[]', '[]', 'https://example.com', $1)`, ref)
		},
		"capture.blob_refs": func(ref string) {
			e.exec(t, `INSERT INTO capture (id, household_id, kind, status, blob_refs) VALUES ($1, $2, 'receipt', 'committed', ARRAY['x', $3])`, capture, e.hh, ref)
		},
		"product.image_blob": func(ref string) {
			e.exec(t, `INSERT INTO product (id, household_id, name, image_blob) VALUES (gen_random_uuid(), $1, 'Beans', $2)`, e.hh, ref)
		},
		"barcode_info.image_ref": func(ref string) {
			e.exec(t, `INSERT INTO barcode_info (code, status, image_ref) VALUES ('00000000000017', 'found', $1)`, ref)
		},
		"store.logo_blob": func(ref string) {
			e.exec(t, `INSERT INTO store (id, household_id, name, logo_blob) VALUES (gen_random_uuid(), $1, 'Corner shop', $2)`, e.hh, ref)
		},
	}
	refs := map[string]string{}
	for _, u := range uses {
		for _, c := range u.columns {
			if insert[c] == nil {
				t.Fatalf("no case for %s", c)
			}
			refs[c] = e.upload(t)
			insert[c](refs[c])
		}
	}
	stray := e.upload(t)
	e.after(t, 0)
	r := e.after(t, 365)
	if r.Deleted != 1 || e.stored(t, stray) {
		t.Errorf("deleted %d, stray photo stored: %v", r.Deleted, e.stored(t, stray))
	}
	for c, ref := range refs {
		if !e.stored(t, ref) {
			t.Errorf("%s: photo in use was deleted", c)
		}
	}
	for _, u := range r.Uses {
		if u.Photos == 0 || u.Bytes == 0 {
			t.Errorf("use %+v", u)
		}
	}
}

func TestCleanupWaitsThenDeletes(t *testing.T) {
	e := newCleanEnv(t)
	ref := e.upload(t)
	recipe := uuid.New()
	e.exec(t, `INSERT INTO recipe (id, household_id, title, cover_blob) VALUES ($1, $2, 'Soup', $3)`, recipe, e.hh, ref)
	ctx := identity.WithPrincipal(t.Context(), &identity.Principal{UserID: uuid.New(), Status: identity.StatusActive, HouseholdID: e.hh})
	thumb, err := e.Photos.Open(ctx, blob.Ref(ref), 256)
	if err != nil {
		t.Fatal(err)
	}
	_ = thumb.Body.Close()
	if r := e.after(t, 100); r.UnusedPhotos != 0 || r.StoredFiles != 2 || r.StoredBytes == 0 {
		t.Fatalf("in use: %+v", r)
	}
	// The time starts when the photo is first seen unused, however old it is.
	e.exec(t, `UPDATE recipe SET cover_blob = NULL WHERE id = $1`, recipe)
	if r := e.after(t, 1); r.UnusedPhotos != 1 || r.UnusedBytes != r.StoredBytes || r.Deleted != 0 {
		t.Fatalf("just dropped: %+v", r)
	}
	due := e.clock.AddDate(0, 0, 30)
	if st, err := e.Status(t.Context()); err != nil || st.NextDeleteAt == nil || !st.NextDeleteAt.Equal(due) || len(st.Runs) != 2 || st.Runs[0].UnusedPhotos != 1 {
		t.Fatalf("status %+v %v", st, err)
	}
	if r := e.after(t, 29); r.Deleted != 0 || !e.stored(t, ref) {
		t.Fatalf("a day early: %+v", r)
	}
	r := e.after(t, 1)
	if r.Deleted != 1 || r.FreedBytes == 0 || r.UnusedPhotos != 0 || r.UnusedBytes != 0 || r.StoredFiles != 0 || r.StoredBytes != 0 {
		t.Fatalf("due: %+v", r)
	}
	if e.stored(t, ref) || e.stored(t, string(thumb.Ref)) {
		t.Error("photo or thumbnail still stored")
	}
	for _, table := range []string{"blob_owner", "blob_variant", "blob_unused"} {
		var n int
		if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM `+table).Scan(&n); err != nil || n != 0 {
			t.Errorf("%s: %d rows %v", table, n, err)
		}
	}
}

func TestCleanupStartsOverWhenUsedAgain(t *testing.T) {
	e := newCleanEnv(t)
	data := e.picture(t)
	ref := e.uploadBytes(t, e.hh, data)
	for name, again := range map[string]func(){
		"uploaded again": func() { e.uploadBytes(t, e.hh, data) },
		"referenced and dropped between runs": func() {
			if ok, err := Owned(t.Context(), e.pool, e.hh, ref); err != nil || !ok {
				t.Fatal(ok, err)
			}
		},
		"granted": func() {
			if ok, err := e.Photos.GrantFor(t.Context(), e.household(t), blob.Ref(ref)); err != nil || !ok {
				t.Fatal(ok, err)
			}
		},
	} {
		e.after(t, 1)
		e.after(t, 28)
		again()
		if r := e.after(t, 1); r.Deleted != 0 || r.UnusedPhotos != 1 {
			t.Errorf("%s: %+v", name, r)
		}
	}
	if r := e.after(t, 30); r.Deleted != 1 {
		t.Errorf("in the end: %+v", r)
	}
}

func TestCleanupOff(t *testing.T) {
	e := newCleanEnv(t)
	if err := settings.SetValue(t.Context(), e.store, FlagCleanup, false, nil); err != nil {
		t.Fatal(err)
	}
	ref := e.upload(t)
	e.after(t, 0)
	if r := e.after(t, 365); r.Deleted != 0 || r.UnusedPhotos != 1 || !e.stored(t, ref) {
		t.Fatalf("%+v", r)
	}
	if st, err := e.Status(t.Context()); err != nil || st.Enabled || st.NextDeleteAt != nil {
		t.Fatalf("%+v %v", st, err)
	}
}

func TestCleanupUnownedAndShared(t *testing.T) {
	e := newCleanEnv(t)
	gone := e.household(t)
	orphan := e.uploadBytes(t, gone, e.picture(t))
	shared, err := e.Photos.UploadShared(t.Context(), "image/png", bytes.NewReader(e.picture(t)))
	if err != nil {
		t.Fatal(err)
	}
	// A saved copy outlives the Discover recipe the photo came with.
	kept, err := e.Photos.UploadShared(t.Context(), "image/png", bytes.NewReader(e.picture(t)))
	if err != nil {
		t.Fatal(err)
	}
	e.exec(t, `INSERT INTO recipe (id, household_id, title, cover_blob) VALUES (gen_random_uuid(), $1, 'Pie', $2)`, e.hh, string(kept.Ref))
	e.exec(t, `DELETE FROM household WHERE id = $1`, gone)
	if r := e.after(t, 1); r.UnusedPhotos != 2 {
		t.Fatalf("%+v", r)
	}
	if r := e.after(t, 30); r.Deleted != 2 || e.stored(t, orphan) || e.stored(t, string(shared.Ref)) || !e.stored(t, string(kept.Ref)) {
		t.Fatalf("%+v", r)
	}
}

// A thumbnail's bytes can also be a photo someone uploaded.
func TestCleanupKeepsThumbnailBytesInUse(t *testing.T) {
	e := newCleanEnv(t)
	a, b := e.upload(t), e.upload(t)
	e.exec(t, `INSERT INTO blob_variant (ref, width, variant_ref, size) VALUES ($1, 256, $2, 1)`, a, b)
	e.exec(t, `INSERT INTO product (id, household_id, name, image_blob) VALUES (gen_random_uuid(), $1, 'Beans', $2)`, e.hh, b)
	e.after(t, 0)
	if r := e.after(t, 30); r.Deleted != 1 || e.stored(t, a) || !e.stored(t, b) {
		t.Fatalf("%+v", r)
	}
}

// A command that checked a photo but hasn't committed keeps it.
func TestCleanupSkipsPhotoBeingUsed(t *testing.T) {
	e := newCleanEnv(t)
	ref := e.upload(t)
	e.after(t, 0)
	tx, err := e.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(t.Context())) }()
	if _, err := tx.Exec(t.Context(), `SELECT pg_advisory_xact_lock_shared(`+lockKey+`)`, ref); err != nil {
		t.Fatal(err)
	}
	if r := e.after(t, 30); r.Deleted != 0 || !e.stored(t, ref) {
		t.Fatalf("%+v", r)
	}
	if _, err := tx.Exec(t.Context(), `INSERT INTO product (id, household_id, name, image_blob) VALUES (gen_random_uuid(), $1, 'Beans', $2)`, e.hh, ref); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	if r := e.after(t, 30); r.Deleted != 0 || r.UnusedPhotos != 0 || !e.stored(t, ref) {
		t.Fatalf("%+v", r)
	}
}

// Uploads racing a deletion of the same bytes never end up without bytes.
func TestUploadRacesDelete(t *testing.T) {
	e := newCleanEnv(t)
	data := e.picture(t)
	ref := e.uploadBytes(t, e.hh, data)
	deleted := 0
	for i := range 40 {
		done := make(chan error, 1)
		go func() {
			gone, err := e.Photos.purge(t.Context(), ref, func(pgx.Tx) (bool, error) { return true, nil })
			deleted += len(gone)
			done <- err
		}()
		_, err := e.Photos.UploadFor(t.Context(), e.hh, "image/png", bytes.NewReader(data))
		if err := errors.Join(err, <-done); err != nil {
			t.Fatal(i, err)
		}
		var owned bool
		if err := e.pool.QueryRow(t.Context(), hasReader, ref).Scan(&owned); err != nil {
			t.Fatal(err)
		}
		if owned != e.stored(t, ref) {
			t.Fatalf("round %d: owned %v, stored %v", i, owned, !owned)
		}
	}
	if deleted == 0 {
		t.Error("nothing was ever deleted: the race was not exercised")
	}
}

func TestReleaseAndDiscard(t *testing.T) {
	e := newCleanEnv(t)
	other := e.household(t)
	data := e.picture(t)
	ref := e.uploadBytes(t, e.hh, data)
	e.uploadBytes(t, other, data)
	step := func(name string, err error, want bool) {
		t.Helper()
		if err != nil || e.stored(t, ref) != want {
			t.Fatalf("%s: stored %v, want %v (%v)", name, !want, want, err)
		}
	}
	step("discard an owned photo", e.Photos.Discard(t.Context(), blob.Ref(ref)), true)
	step("the other household still has it", e.Photos.Release(t.Context(), e.hh, blob.Ref(ref)), true)
	step("nobody has it", e.Photos.Release(t.Context(), other, blob.Ref(ref)), false)
	got, _, err := e.Photos.store.Put(t.Context(), bytes.NewReader(data))
	if err != nil || string(got) != ref {
		t.Fatal(got, err)
	}
	step("discard the server's own", e.Photos.Discard(t.Context(), got), false)
}

func TestCleanupRunsAreCapped(t *testing.T) {
	e := newCleanEnv(t)
	e.exec(t, fmt.Sprintf(`INSERT INTO photo_cleanup_run (id, started_at, finished_at)
		SELECT gen_random_uuid(), timestamptz '2026-01-01' + n * interval '1 day', now() FROM generate_series(1, %d) n`, keepRuns+5))
	e.after(t, 0)
	var n int
	if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM photo_cleanup_run`).Scan(&n); err != nil || n != keepRuns {
		t.Fatalf("%d runs kept %v", n, err)
	}
}
