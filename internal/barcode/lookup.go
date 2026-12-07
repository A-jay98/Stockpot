package barcode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png" // decoder registration
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp" // decoder registration

	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/media"
	"github.com/a-jay98/stockpot/internal/recipes/importer"
	"github.com/a-jay98/stockpot/internal/settings"
)

// Cache lifetimes of barcode_info rows by status.
const (
	foundTTL    = 180 * 24 * time.Hour
	notFoundTTL = 30 * 24 * time.Hour
	// partialMissTTL: a miss while some source was rate limited or down is
	// asked again after a day, not on every scan and not after 30 days.
	partialMissTTL = 24 * time.Hour
	errorTTL       = time.Hour
	// imageTimeout bounds the front image download inside a lookup.
	imageTimeout = 4 * time.Second
	imageRetry   = 24 * time.Hour // after a failed image download
)

// Sources and statuses of a lookup (barcode_lookup and the API).
const (
	SourceMemory = "memory"
	SourceCache  = "cache"
	SourceOFF    = "off" // asked online (barcode.sources); the provider says which database answered
	SourceNone   = "none"

	StatusFound    = "found"
	StatusNotFound = "not_found"
	StatusError    = "error"
	StatusSkipped  = "skipped"
)

// Images stores OFF front images as household blobs.
type Images interface {
	// Save downloads url, re-encodes it and stores it for household hh.
	Save(ctx context.Context, hh uuid.UUID, url string) (string, error)
	// Grant lets hh use a ref already stored for another household; false
	// when no household holds it any more.
	Grant(ctx context.Context, hh uuid.UUID, ref string) (bool, error)
}

// Fetcher is the part of OFF the service uses (a fake in tests).
type Fetcher interface {
	Get(ctx context.Context, gtin string) (Product, bool, error)
}

// Deps are the service's collaborators.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	OFF      Fetcher
	Images   Images // nil: no images
	Res      catalog.Resolver
	Now      func() time.Time
}

// Service answers GET /v1/barcodes/{code}.
type Service struct{ d Deps }

// New returns the lookup service.
func New(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{d: d}
}

// HouseholdProduct is the product a household linked the code to.
type HouseholdProduct struct {
	ID    uuid.UUID
	Name  string
	Brand *string
}

// Info is the Open Food Facts product (from the cache or a fresh read).
type Info struct {
	Name         string
	Brand        *string
	QuantityText *string
	Qty          *string
	Unit         *string
	Categories   []string
	ImageRef     *string // a blob the household may show
	Provider     *string // which database answered (Provider*)
}

// Suggestion is a new product prefilled from Info.
type Suggestion struct {
	Name         string
	Brand        *string
	IngredientID *uuid.UUID
	Ingredient   *string
	CategoryID   *uuid.UUID
	Confidence   float32
	DefaultQty   *string
	DefaultUnit  *string
	LocationHint *string
}

// Result is one lookup.
type Result struct {
	Code       Code
	Source     string
	Status     string
	Product    *HouseholdProduct
	Info       *Info
	Suggestion *Suggestion
	Provider   *string // the database that answered (cache or online)
}

// Lookup resolves a scanned code for household hh: memory, then the cache,
// then Open Food Facts. Parse errors are returned as is (the API answers 422).
func (s *Service) Lookup(ctx context.Context, hh uuid.UUID, raw, format string) (Result, error) {
	start := s.d.Now()
	code, err := Parse(raw, format)
	if err != nil {
		return Result{}, err
	}
	res := Result{Code: code, Source: SourceNone, Status: StatusSkipped}
	defer func() {
		s.log(ctx, hh, res, s.d.Now().Sub(start))
	}()

	p, err := s.memory(ctx, hh, code.Key)
	if err != nil {
		return Result{}, err
	}
	if p != nil {
		res.Source, res.Status, res.Product = SourceMemory, StatusFound, p
		return res, nil
	}
	if !code.Lookupable() || !FlagLookup.Get(s.d.Settings) || len(SourceNames(SettingSources.Get(s.d.Settings))) == 0 {
		return res, nil
	}
	row, fresh, err := s.cached(ctx, code.GTIN)
	if err != nil {
		return Result{}, err
	}
	if fresh {
		res.Source = SourceCache
	} else {
		res.Source = SourceOFF
		row, err = s.fetch(ctx, code.GTIN, row)
		if err != nil {
			return Result{}, err
		}
	}
	res.Status = row.status
	res.Provider = row.provider
	if row.status != StatusFound {
		return res, nil
	}
	res.Info = s.info(ctx, hh, row)
	res.Suggestion, err = s.suggest(ctx, hh, res.Info)
	if err != nil {
		return Result{}, err
	}
	return res, nil
}

func (s *Service) memory(ctx context.Context, hh uuid.UUID, key string) (*HouseholdProduct, error) {
	var p HouseholdProduct
	err := s.d.Pool.QueryRow(ctx, `SELECT p.id, p.name, p.brand FROM product_barcode b
		JOIN product p ON p.id = b.product_id AND p.deleted_at IS NULL
		WHERE b.household_id = $1 AND b.code = $2 AND b.deleted_at IS NULL`, hh, key).Scan(&p.ID, &p.Name, &p.Brand)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &p, nil
}

// infoRow is a barcode_info row.
type infoRow struct {
	code, status                         string
	name, brand, quantityText, qty, unit *string
	categories                           []string
	imageURL, imageRef, provider         *string
	imageFailedAt                        *time.Time
	fetchedAt                            time.Time
}

func (s *Service) cached(ctx context.Context, gtin string) (infoRow, bool, error) {
	r := infoRow{code: gtin}
	err := s.d.Pool.QueryRow(ctx, `SELECT status, name, brand, quantity_text, qty::text, unit, categories, image_url, image_ref, image_failed_at, fetched_at, provider
		FROM barcode_info WHERE code = $1`, gtin).Scan(&r.status, &r.name, &r.brand, &r.quantityText, &r.qty, &r.unit,
		&r.categories, &r.imageURL, &r.imageRef, &r.imageFailedAt, &r.fetchedAt, &r.provider)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, false, nil
	}
	if err != nil {
		return r, false, err
	}
	ttl := map[string]time.Duration{StatusFound: foundTTL, StatusNotFound: notFoundTTL, StatusError: errorTTL}[r.status]
	return r, s.d.Now().Sub(r.fetchedAt) < ttl, nil
}

// fetch asks the online sources and stores the answer. A rate-limited call
// is not cached (and keeps a stale row's data when there is one); a miss
// where only some sources answered is cached for a day.
func (s *Service) fetch(ctx context.Context, gtin string, stale infoRow) (infoRow, error) {
	p, found, err := s.d.OFF.Get(ctx, gtin)
	partial := errors.Is(err, ErrPartialMiss)
	if partial {
		err = nil
	}
	if errors.Is(err, ErrRateLimited) {
		if stale.status == StatusFound || stale.status == StatusNotFound {
			return stale, nil
		}
		return infoRow{code: gtin, status: StatusError}, nil
	}
	r := infoRow{code: gtin, fetchedAt: s.d.Now()}
	var payload json.RawMessage
	var errText *string
	switch {
	case err != nil:
		if stale.status == StatusFound { // keep serving what we had; retry in an hour
			stale.fetchedAt = s.d.Now().Add(errorTTL - foundTTL)
			_, uerr := s.d.Pool.Exec(ctx, `UPDATE barcode_info SET fetched_at = $2 WHERE code = $1`, gtin, stale.fetchedAt)
			return stale, uerr
		}
		r.status = StatusError
		e := err.Error()
		errText = &e
		slog.WarnContext(ctx, "barcode lookup failed", "code", gtin, "err", err)
	case !found:
		r.status = StatusNotFound
		if partial {
			r.fetchedAt = s.d.Now().Add(partialMissTTL - notFoundTTL)
		}
	default:
		r.status = StatusFound
		r.name = &p.Name
		r.brand = nonEmpty(p.Brand)
		r.quantityText = nonEmpty(p.QuantityText)
		if q, u := ParseQuantityText(p.QuantityText); q != "" {
			r.qty, r.unit = &q, &u
		}
		r.categories = p.Categories
		r.imageURL = nonEmpty(p.ImageURL)
		r.provider = nonEmpty(p.Provider)
		if stale.imageURL != nil && r.imageURL != nil && *stale.imageURL == *r.imageURL {
			r.imageRef, r.imageFailedAt = stale.imageRef, stale.imageFailedAt
		}
		payload = p.Payload
	}
	if r.categories == nil {
		r.categories = []string{}
	}
	_, err = s.d.Pool.Exec(ctx, `INSERT INTO barcode_info (code, status, name, brand, quantity_text, qty, unit, categories, image_url, image_ref, off_payload, error, fetched_at, provider)
		VALUES ($1, $2, $3, $4, $5, $6::text::numeric, $7, $8, $9, $10, $11, $12, $13, $14)
		ON CONFLICT (code) DO UPDATE SET status = excluded.status, name = excluded.name, brand = excluded.brand,
			quantity_text = excluded.quantity_text, qty = excluded.qty, unit = excluded.unit, categories = excluded.categories,
			image_url = excluded.image_url, image_ref = excluded.image_ref,
			image_failed_at = CASE WHEN barcode_info.image_url IS NOT DISTINCT FROM excluded.image_url THEN barcode_info.image_failed_at END,
			off_payload = excluded.off_payload,
			error = excluded.error, fetched_at = excluded.fetched_at, provider = excluded.provider`,
		gtin, r.status, r.name, r.brand, r.quantityText, r.qty, r.unit, r.categories, r.imageURL, r.imageRef, payload, errText, r.fetchedAt, r.provider)
	return r, err
}

func nonEmpty(s string) *string {
	if s = strings.TrimSpace(s); s == "" {
		return nil
	}
	return &s
}

// info turns a found row into the household's view, storing or granting
// the front image on the way (best effort: a lookup never fails on it).
func (s *Service) info(ctx context.Context, hh uuid.UUID, r infoRow) *Info {
	in := &Info{Name: deref(r.name), Brand: r.brand, QuantityText: r.quantityText, Qty: r.qty, Unit: r.unit, Categories: r.categories, Provider: r.provider}
	if s.d.Images == nil || r.imageURL == nil {
		return in
	}
	ictx, cancel := context.WithTimeout(ctx, imageTimeout)
	defer cancel()
	if r.imageRef != nil {
		ok, err := s.d.Images.Grant(ictx, hh, *r.imageRef)
		if err != nil {
			slog.WarnContext(ctx, "grant barcode image", "code", r.code, "err", err)
			return in
		}
		if ok {
			in.ImageRef = r.imageRef
			return in
		}
	}
	if r.imageFailedAt != nil && s.d.Now().Sub(*r.imageFailedAt) < imageRetry {
		return in
	}
	ref, err := s.d.Images.Save(ictx, hh, *r.imageURL)
	if err != nil {
		slog.WarnContext(ctx, "save barcode image", "code", r.code, "url", *r.imageURL, "err", err)
		if _, err := s.d.Pool.Exec(ctx, `UPDATE barcode_info SET image_failed_at = $2 WHERE code = $1`, r.code, s.d.Now()); err != nil {
			slog.WarnContext(ctx, "record barcode image failure", "code", r.code, "err", err)
		}
		return in
	}
	if _, err := s.d.Pool.Exec(ctx, `UPDATE barcode_info SET image_ref = $2, image_failed_at = NULL WHERE code = $1`, r.code, ref); err != nil {
		slog.WarnContext(ctx, "record barcode image", "code", r.code, "err", err)
	}
	in.ImageRef = &ref
	return in
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// suggest prefills a new product: the resolver on the OFF name, else on
// the most specific category tag. Low confidence is fine: the product is
// created without an ingredient and the enrich job finishes the match.
func (s *Service) suggest(ctx context.Context, hh uuid.UUID, in *Info) (*Suggestion, error) {
	sg := &Suggestion{Name: in.Name, Brand: in.Brand, DefaultQty: in.Qty, DefaultUnit: in.Unit}
	var m *resolve.Match
	var err error
	if s.d.Res != nil {
		m, err = s.d.Res.Resolve(ctx, s.d.Pool, hh, in.Name, in.Brand)
		if err != nil {
			return nil, err
		}
		for i := len(in.Categories) - 1; m == nil && i >= 0 && i >= len(in.Categories)-3; i-- {
			if t := categoryText(in.Categories[i]); t != "" {
				if m, err = s.d.Res.Resolve(ctx, s.d.Pool, hh, t, nil); err != nil {
					return nil, err
				}
				if m != nil {
					m.Confidence = min(m.Confidence, 0.8) // a category is a guess at best
				}
			}
		}
	}
	if m == nil {
		return sg, nil
	}
	sg.IngredientID, sg.Ingredient, sg.Confidence = &m.IngredientID, &m.Name, m.Confidence
	if m.LocationHint != "" {
		sg.LocationHint = &m.LocationHint
	}
	if m.CategorySlug != "" {
		var id uuid.UUID
		err := s.d.Pool.QueryRow(ctx, `SELECT id FROM category WHERE slug = $1 AND deleted_at IS NULL
			AND (household_id = $2 OR household_id IS NULL) ORDER BY household_id NULLS LAST LIMIT 1`, m.CategorySlug, hh).Scan(&id)
		switch {
		case err == nil:
			sg.CategoryID = &id
		case !errors.Is(err, pgx.ErrNoRows):
			return nil, err
		}
	}
	return sg, nil
}

// categoryText reads an English OFF tag ("en:semi-skimmed-milks") as text.
func categoryText(tag string) string {
	lang, t, ok := strings.Cut(tag, ":")
	if !ok || lang != "en" {
		return ""
	}
	return strings.ReplaceAll(t, "-", " ")
}

func (s *Service) log(ctx context.Context, hh uuid.UUID, r Result, d time.Duration) {
	var household *uuid.UUID
	if hh != uuid.Nil {
		household = &hh
	}
	if _, err := s.d.Pool.Exec(context.WithoutCancel(ctx), `INSERT INTO barcode_lookup (household_id, code, source, status, ms, provider) VALUES ($1, $2, $3, $4, $5, $6)`,
		household, truncate(r.Code.Key, 200), r.Source, r.Status, d.Milliseconds(), r.Provider); err != nil {
		slog.WarnContext(ctx, "log barcode lookup", "err", err)
	}
}

// Sweepers prune the lookup log.
func (s *Service) Sweepers() []jobs.Sweeper {
	return []jobs.Sweeper{{
		Name: "barcode_lookup",
		Days: SettingRetentionDays,
		Sweep: func(ctx context.Context, before time.Time) (int64, error) {
			tag, err := s.d.Pool.Exec(ctx, `DELETE FROM barcode_lookup WHERE created_at < $1`, before)
			return tag.RowsAffected(), err
		},
	}}
}

// Stats is the Admin → Capture tile: lookups over the last week.
type Stats struct {
	Lookups   int64
	Memory    int64
	Cache     int64
	OFF       int64
	Found     int64
	NotFound  int64
	Errors    int64
	OFFCalls  int64 // in the last 24 h
	CachedOFF int64 // barcode_info rows
	// Found lookups (online or cache) by provider over the week.
	Providers map[string]int64
	// Codes households linked (barcode_vote), and those households disagree on.
	VotedCodes int64
	Disputed   int64
}

// Stats reads the admin tile numbers.
func (s *Service) Stats(ctx context.Context) (Stats, error) {
	var st Stats
	since := s.d.Now().Add(-7 * 24 * time.Hour)
	err := s.d.Pool.QueryRow(ctx, `SELECT count(*),
			count(*) FILTER (WHERE source = 'memory'), count(*) FILTER (WHERE source = 'cache'), count(*) FILTER (WHERE source = 'off'),
			count(*) FILTER (WHERE status = 'found'), count(*) FILTER (WHERE status = 'not_found'), count(*) FILTER (WHERE status = 'error'),
			count(*) FILTER (WHERE source = 'off' AND created_at >= $2),
			(SELECT count(*) FROM barcode_info)
		FROM barcode_lookup WHERE created_at >= $1`, since, s.d.Now().Add(-24*time.Hour)).Scan(
		&st.Lookups, &st.Memory, &st.Cache, &st.OFF, &st.Found, &st.NotFound, &st.Errors, &st.OFFCalls, &st.CachedOFF)
	if err != nil {
		return st, err
	}
	st.Providers = map[string]int64{}
	rows, err := s.d.Pool.Query(ctx, `SELECT provider, count(*) FROM barcode_lookup
		WHERE created_at >= $1 AND status = 'found' AND provider IS NOT NULL GROUP BY provider`, since)
	if err != nil {
		return st, err
	}
	defer rows.Close()
	for rows.Next() {
		var p string
		var n int64
		if err := rows.Scan(&p, &n); err != nil {
			return st, err
		}
		st.Providers[p] = n
	}
	if err := rows.Err(); err != nil {
		return st, err
	}
	err = s.d.Pool.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE answers > 1) FROM (
			SELECT v.code, count(DISTINCT coalesce(v.ingredient_id::text, lower(v.name))) AS answers FROM barcode_vote v
			JOIN product p ON p.id = v.product_id AND p.deleted_at IS NULL GROUP BY v.code) c`).
		Scan(&st.VotedCodes, &st.Disputed)
	return st, err
}

// MediaImages stores OFF images through the photo pipeline.
type MediaImages struct {
	// Fetch downloads an image (the hardened fetcher, restricted to
	// the Open Facts image hosts); it returns the bytes.
	Fetch func(ctx context.Context, url string) ([]byte, error)
	// Upload stores JPEG bytes for hh and returns the ref.
	Upload func(ctx context.Context, hh uuid.UUID, contentType string, data []byte) (string, error)
	// GrantRef lets hh reference an existing ref.
	GrantRef func(ctx context.Context, hh uuid.UUID, ref string) (bool, error)
}

// maxImageSide bounds a decoded OFF image (front_small is 200 px).
const maxImageSide = 2048

// Save implements Images: decode, re-encode as JPEG (drops metadata and
// anything that isn't pixels), store.
func (m MediaImages) Save(ctx context.Context, hh uuid.UUID, url string) (string, error) {
	data, err := m.Fetch(ctx, url)
	if err != nil {
		return "", err
	}
	jpg, err := reencode(data)
	if err != nil {
		return "", err
	}
	return m.Upload(ctx, hh, "image/jpeg", jpg)
}

// Grant implements Images.
func (m MediaImages) Grant(ctx context.Context, hh uuid.UUID, ref string) (bool, error) {
	return m.GrantRef(ctx, hh, ref)
}

func reencode(data []byte) ([]byte, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("decode image: %w", err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > maxImageSide || cfg.Height > maxImageSide {
		return nil, fmt.Errorf("image is %d×%d", cfg.Width, cfg.Height)
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("decode image: %w", err)
	}
	// JPEG has no alpha: transparent areas become white, not black.
	dst := image.NewRGBA(img.Bounds())
	draw.Draw(dst, dst.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	draw.Draw(dst, dst.Bounds(), img, img.Bounds().Min, draw.Over)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 85}); err != nil {
		return nil, fmt.Errorf("encode image: %w", err)
	}
	return buf.Bytes(), nil
}

// MediaImagesFor wires MediaImages to the hardened fetcher and the photo
// service.
func MediaImagesFor(f *importer.Fetcher, m *media.Service) MediaImages {
	return MediaImages{
		Fetch: func(ctx context.Context, url string) ([]byte, error) {
			page, _, err := f.FetchImage(ctx, url)
			return page.Body, err
		},
		Upload: func(ctx context.Context, hh uuid.UUID, contentType string, data []byte) (string, error) {
			info, err := m.UploadFor(ctx, hh, contentType, bytes.NewReader(data))
			return string(info.Ref), err
		},
		GrantRef: func(ctx context.Context, hh uuid.UUID, ref string) (bool, error) {
			return m.GrantFor(ctx, hh, blob.Ref(ref))
		},
	}
}
