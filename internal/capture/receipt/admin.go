package receipt

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/capture"
	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/llm"
)

// AdminStatus is Admin → Capture.
type AdminStatus struct {
	Receipts, LLM bool
	Mode          string
	// Vision: a vision model could take a receipt now.
	Vision bool
	// Captures by status (all kinds) created in the last 24 h and 14 days.
	Last24h, Last14d map[string]int
	// Kinds counts captures by kind over 14 days.
	Kinds    map[string]int
	Failures []AdminCapture
	Recent   []AdminCapture
	OCR      OCRStatus
	Aliases  int
}

// AdminCapture is a receipt capture on the admin page.
type AdminCapture struct {
	ID        uuid.UUID
	Household string
	Kind      string
	Status    string
	Code      string
	Detail    string
	Attempts  int
	Photos    int
	Lines     int
	Matched   int
	StoreText *string
	UpdatedAt time.Time
}

// ErrCaptureNotFound means no live receipt capture has that id.
var ErrCaptureNotFound = errors.New("receipt capture not found")

// ErrNoPhotos means the receipt's photos are gone (retention), so it can't be
// read again.
var ErrNoPhotos = errors.New("the receipt's photos are no longer kept")

// AdminStatus gathers the page.
func (s *Service) AdminStatus(ctx context.Context) (AdminStatus, error) {
	st := AdminStatus{
		Receipts: capture.FlagReceipt.Get(s.d.Settings), LLM: FlagLLM.Get(s.d.Settings), Mode: SettingMode.Get(s.d.Settings),
		Last24h: map[string]int{}, Last14d: map[string]int{}, Kinds: map[string]int{}, Failures: []AdminCapture{}, Recent: []AdminCapture{},
	}
	now := s.d.Now()
	rows, err := s.d.Pool.Query(ctx, `SELECT kind, status, count(*) FILTER (WHERE created_at >= $1), count(*)
		FROM capture WHERE created_at >= $2 AND deleted_at IS NULL GROUP BY kind, status`, now.Add(-24*time.Hour), now.Add(-14*24*time.Hour))
	if err != nil {
		return st, err
	}
	for rows.Next() {
		var kind, status string
		var day, fortnight int
		if err := rows.Scan(&kind, &status, &day, &fortnight); err != nil {
			rows.Close()
			return st, err
		}
		if day > 0 {
			st.Last24h[status] += day
		}
		st.Last14d[status] += fortnight
		st.Kinds[kind] += fortnight
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return st, err
	}
	if st.Failures, err = s.adminCaptures(ctx, `c.status IN ('failed', 'needs_input', 'waiting_quota')`); err != nil {
		return st, err
	}
	if st.Recent, err = s.adminCaptures(ctx, `true`); err != nil {
		return st, err
	}
	if err := s.d.Pool.QueryRow(ctx, `SELECT count(*) FROM receipt_alias`).Scan(&st.Aliases); err != nil {
		return st, err
	}
	if s.d.OCR != nil {
		st.OCR = s.d.OCR.Status(ctx)
	} else {
		st.OCR.Error = "not configured"
	}
	if h, ok := s.d.LLM.(interface {
		Headroom(context.Context, llm.Needs) (bool, time.Time)
	}); ok {
		st.Vision, _ = h.Headroom(ctx, llm.Needs{Vision: true})
	}
	return st, nil
}

func (s *Service) adminCaptures(ctx context.Context, where string) ([]AdminCapture, error) {
	out := []AdminCapture{}
	rows, err := s.d.Pool.Query(ctx, `SELECT c.id, h.name, c.kind, c.status, c.error, c.attempts, cardinality(c.blob_refs),
			coalesce((c.summary->>'lines')::int, 0), coalesce((c.summary->>'matched')::int, 0), c.store_text, c.updated_at
		FROM capture c JOIN household h ON h.id = c.household_id
		WHERE c.kind = 'receipt' AND c.deleted_at IS NULL AND `+where+`
		ORDER BY c.updated_at DESC LIMIT 30`)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var a AdminCapture
		var raw []byte
		if err := rows.Scan(&a.ID, &a.Household, &a.Kind, &a.Status, &raw, &a.Attempts, &a.Photos, &a.Lines, &a.Matched, &a.StoreText, &a.UpdatedAt); err != nil {
			return out, err
		}
		var p problem
		if json.Unmarshal(raw, &p) == nil {
			a.Code, a.Detail = p.Code, p.Detail
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// AdminRetry reads a failed, handed-back or waiting receipt again (audited).
// A receipt that already has lines is in review and isn't read again.
func (s *Service) AdminRetry(ctx context.Context, id uuid.UUID) error {
	return pgx.BeginFunc(ctx, s.d.Pool, func(tx pgx.Tx) error {
		var status string
		var lines, photos int
		err := tx.QueryRow(ctx, `SELECT status, (SELECT count(*) FROM capture_line l WHERE l.capture_id = c.id), cardinality(blob_refs)
			FROM capture c WHERE id = $1 AND kind = 'receipt' AND deleted_at IS NULL FOR UPDATE`, id).Scan(&status, &lines, &photos)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrCaptureNotFound
		}
		if err != nil {
			return err
		}
		switch status {
		case capture.StatusFailed, capture.StatusNeedsInput, capture.StatusWaitingQuota, capture.StatusQueued:
		default:
			return nil
		}
		if lines > 0 {
			return nil
		}
		if photos == 0 {
			return ErrNoPhotos
		}
		if _, err := tx.Exec(ctx, `UPDATE capture SET status = 'queued', error = NULL, attempts = 0 WHERE id = $1`, id); err != nil {
			return err
		}
		if err := capture.EnqueueReceipt(ctx, s.client, tx, id); err != nil {
			return err
		}
		return audit.Record(ctx, tx, "capture.receipt.admin_retry", audit.Target{Type: "capture", ID: id.String()},
			map[string]any{"status": status}, map[string]any{"status": capture.StatusQueued})
	})
}

// Sweepers prune the capture log and, when retention.receipt_photo_days is
// set, the photos of receipts that are done with.
func (s *Service) Sweepers() []jobs.Sweeper {
	const batch = 5000
	return []jobs.Sweeper{{
		Name: "capture_log",
		Days: SettingLogDays,
		Sweep: func(ctx context.Context, before time.Time) (int64, error) {
			return jobs.SweepInBatches(ctx, batch, func(ctx context.Context) (int64, error) {
				tag, err := s.d.Pool.Exec(ctx, `DELETE FROM capture_log WHERE id IN (SELECT id FROM capture_log WHERE created_at < $1 LIMIT $2)`, before, batch)
				return tag.RowsAffected(), err
			})
		},
	}, {
		Name: "receipt_photos",
		Days: SettingPhotoDays,
		Sweep: func(ctx context.Context, before time.Time) (int64, error) {
			if SettingPhotoDays.Get(s.d.Settings) <= 0 {
				return 0, nil // keep
			}
			return s.sweepPhotos(ctx, before)
		},
	}}
}

// blobInUse reports whether household $1 still refers to blob $2 anywhere
// that keeps photos.
const blobInUse = `SELECT EXISTS (SELECT 1 FROM capture WHERE household_id = $1 AND $2 = ANY(blob_refs))
	OR EXISTS (SELECT 1 FROM recipe_import WHERE household_id = $1 AND $2 = ANY(blob_refs))
	OR EXISTS (SELECT 1 FROM recipe WHERE household_id = $1 AND cover_blob = $2)
	OR EXISTS (SELECT 1 FROM recipe_photo WHERE household_id = $1 AND blob_ref = $2)
	OR EXISTS (SELECT 1 FROM product WHERE household_id = $1 AND image_blob = $2)`

// sweepPhotos forgets the photos of settled receipts last changed before
// before: the capture keeps its lines, the household loses the photo, and
// the bytes go once no household holds them.
func (s *Service) sweepPhotos(ctx context.Context, before time.Time) (int64, error) {
	const batch = 100
	var n int64
	for {
		var refs []string
		got := 0
		err := pgx.BeginFunc(ctx, s.d.Pool, func(tx pgx.Tx) error {
			rows, err := tx.Query(ctx, `UPDATE capture c SET blob_refs = '{}' FROM (
					SELECT id, household_id, blob_refs FROM capture
					WHERE kind = 'receipt' AND cardinality(blob_refs) > 0 AND updated_at < $1
					  AND (status IN ('committed', 'cancelled', 'failed') OR deleted_at IS NOT NULL)
					LIMIT 100 FOR UPDATE) old
				WHERE c.id = old.id RETURNING old.household_id, old.blob_refs`, before)
			if err != nil {
				return err
			}
			type gone struct {
				hh   uuid.UUID
				refs []string
			}
			var all []gone
			for rows.Next() {
				var g gone
				if err := rows.Scan(&g.hh, &g.refs); err != nil {
					rows.Close()
					return err
				}
				all = append(all, g)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
			got = len(all)
			for _, g := range all {
				n++
				for _, ref := range g.refs {
					// Still used elsewhere in the household (a retake of the same
					// photo, a product or recipe picture of the same bytes)?
					var used bool
					if err := tx.QueryRow(ctx, blobInUse, g.hh, ref).Scan(&used); err != nil {
						return err
					}
					if used {
						continue
					}
					if _, err := tx.Exec(ctx, `DELETE FROM blob_owner WHERE ref = $1 AND household_id = $2`, ref, g.hh); err != nil {
						return err
					}
					var held bool
					if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM blob_owner WHERE ref = $1) OR EXISTS (SELECT 1 FROM blob_shared WHERE ref = $1)`, ref).Scan(&held); err != nil {
						return err
					}
					if !held {
						refs = append(refs, ref)
					}
				}
			}
			return nil
		})
		if err != nil {
			return n, err
		}
		for _, ref := range refs {
			s.deleteBlob(ctx, ref)
		}
		if got < batch {
			return n, nil
		}
	}
}

// deleteBlob removes a photo's bytes and thumbnails.
func (s *Service) deleteBlob(ctx context.Context, ref string) {
	// The same bytes may have been uploaded again since the sweep's commit.
	var held bool
	if err := s.d.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM blob_owner WHERE ref = $1) OR EXISTS (SELECT 1 FROM blob_shared WHERE ref = $1)`, ref).Scan(&held); err != nil || held {
		return
	}
	var variants []string
	rows, err := s.d.Pool.Query(ctx, `DELETE FROM blob_variant WHERE ref = $1 RETURNING variant_ref`, ref)
	if err == nil {
		variants, err = pgx.CollectRows(rows, pgx.RowTo[string])
	}
	if err != nil {
		slog.WarnContext(ctx, "receipt: forget photo thumbnails", "ref", ref, "err", err)
	}
	for _, r := range append(variants, ref) {
		if err := s.d.Blobs.Delete(ctx, blob.Ref(r)); err != nil && !errors.Is(err, blob.ErrNotFound) {
			slog.WarnContext(ctx, "receipt: delete photo", "ref", r, "err", err)
		}
	}
}
