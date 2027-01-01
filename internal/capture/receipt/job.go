package receipt

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"

	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/capture"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/reqctx"
	"github.com/a-jay98/stockpot/internal/shopping"
	"github.com/a-jay98/stockpot/internal/syncdb"
)

// problem is capture.error, as the client shows it.
type problem struct {
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

var (
	probOff       = problem{"receipt_off", capture.ReceiptOffDetail}
	probNoReader  = problem{"receipt_unavailable", "Receipts can't be read right now. Type the items instead."}
	probNotRecpt  = problem{"not_a_receipt", "That doesn't look like a receipt. Retake the photo or type the items."}
	probNoLines   = problem{"no_lines", "No items could be read from this photo. Retake it closer, or type the items."}
	probBlurry    = problem{"unreadable", "The text on this photo couldn't be read. Retake it flat and close up, in even light, or type the items."}
	probPhotoGone = problem{"photo_missing", "A photo of this receipt is missing. Retake it."}
	probQuota     = problem{"llm_unavailable", "Waiting for AI quota. It continues by itself."}
)

// needsInput stops a read and hands the receipt to the user.
type needsInput struct{ p problem }

func (n *needsInput) Error() string { return "needs input: " + n.p.Code }

var errCancelled = errors.New("receipt capture cancelled")

// live are the statuses a read may (re)start from.
var live = map[string]bool{
	capture.StatusQueued: true, capture.StatusReading: true, capture.StatusMatching: true, capture.StatusWaitingQuota: true,
}

type row struct {
	ID        uuid.UUID
	Household uuid.UUID
	Kind      string
	Status    string
	Refs      []string
	Store     *uuid.UUID
	Deleted   bool
}

func (s *Service) load(ctx context.Context, id uuid.UUID) (row, error) {
	var r row
	err := s.d.Pool.QueryRow(ctx, `SELECT id, household_id, kind, status, blob_refs, store_id, deleted_at IS NOT NULL
		FROM capture WHERE id = $1`, id).Scan(&r.ID, &r.Household, &r.Kind, &r.Status, &r.Refs, &r.Store, &r.Deleted)
	return r, err
}

// ReadReceipt runs one attempt of the stage machine (capture.ReceiptReader):
// reading → matching → review, or needs_input / waiting_quota / failed.
func (s *Service) ReadReceipt(ctx context.Context, job *river.Job[capture.ReceiptArgs]) error {
	r, err := s.load(ctx, job.Args.CaptureID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if r.Deleted || r.Kind != capture.KindReceipt || !live[r.Status] {
		return nil
	}
	if !capture.FlagReceipt.Get(s.d.Settings) {
		s.setStatus(ctx, r.ID, capture.StatusNeedsInput, &probOff)
		return nil
	}
	if !s.acquire(r.Household) {
		return river.JobSnooze(10 * time.Second)
	}
	defer s.release(r.Household)

	ctx = reqctx.With(ctx, &reqctx.Info{HouseholdID: r.Household, RequestID: fmt.Sprintf("job-%d", job.ID)})
	ctx = withTrace(ctx, r.ID, job.Attempt)
	// A person is waiting for the first try; retries yield to them.
	prio := llm.Interactive
	if job.Attempt > 1 {
		prio = llm.Background
	}
	s.setAttempts(ctx, r.ID, job.Attempt)
	err = s.run(ctx, r, prio)
	s.logResult(ctx, err)
	var need *needsInput
	switch {
	case err == nil, errors.Is(err, errCancelled):
		return nil
	case errors.As(err, &need):
		s.setStatus(ctx, r.ID, capture.StatusNeedsInput, &need.p)
		return nil
	case errors.Is(err, llm.ErrUnavailable):
		s.setStatus(ctx, r.ID, capture.StatusWaitingQuota, &probQuota)
		return river.JobSnooze(s.quotaWait(ctx))
	case errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded):
		if ctx.Err() != nil && job.Attempt < job.MaxAttempts {
			s.setStatus(ctx, r.ID, capture.StatusQueued, nil)
			return err
		}
	}
	slog.WarnContext(ctx, "receipt read attempt failed", "capture", r.ID, "attempt", job.Attempt, "err", err)
	if job.Attempt >= job.MaxAttempts {
		code := "failed"
		if errors.Is(err, llm.ErrBadOutput) {
			code = "llm_bad_output"
		}
		s.setStatus(ctx, r.ID, capture.StatusFailed, &problem{code, "This receipt couldn't be read. Retake the photo or type the items."})
		return nil
	}
	s.setStatus(ctx, r.ID, capture.StatusQueued, nil)
	return err
}

// quotaWait is how long to snooze while no model has quota: until the
// router expects one back, between one minute and six hours.
func (s *Service) quotaWait(ctx context.Context) time.Duration {
	wait := 15 * time.Minute
	if at := s.quotaBack(ctx); !at.IsZero() {
		wait = time.Until(at) + time.Minute
	}
	return min(max(wait, time.Minute), 6*time.Hour)
}

// quotaBack is when the router expects a vision model back; zero when it
// can't say (none configured, AI off) or the LLM isn't the router.
func (s *Service) quotaBack(ctx context.Context) time.Time {
	h, ok := s.d.LLM.(interface {
		Headroom(context.Context, llm.Needs) (bool, time.Time)
	})
	if !ok {
		return time.Time{}
	}
	_, at := h.Headroom(ctx, llm.Needs{Vision: true})
	return at
}

func (s *Service) setStatus(ctx context.Context, id uuid.UUID, status string, p *problem) {
	var raw []byte
	if p != nil {
		raw, _ = json.Marshal(p)
	}
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if _, err := s.d.Pool.Exec(wctx, `UPDATE capture SET status = $2, error = $3
		WHERE id = $1 AND deleted_at IS NULL AND status IN ('queued', 'reading', 'matching', 'waiting_quota')
		AND (status <> $2 OR error IS DISTINCT FROM $3)`, id, status, raw); err != nil {
		slog.ErrorContext(ctx, "receipt: set status", "capture", id, "err", err)
	}
}

func (s *Service) setAttempts(ctx context.Context, id uuid.UUID, n int) {
	if _, err := s.d.Pool.Exec(ctx, `UPDATE capture SET attempts = $2 WHERE id = $1 AND attempts <> $2`, id, n); err != nil {
		slog.WarnContext(ctx, "receipt: set attempts", "capture", id, "err", err)
	}
}

// stage moves to the next status unless the capture was cancelled meanwhile.
func (s *Service) stage(ctx context.Context, id uuid.UUID, status string) error {
	tag, err := s.d.Pool.Exec(ctx, `UPDATE capture SET status = $2, error = NULL
		WHERE id = $1 AND deleted_at IS NULL AND status IN ('queued', 'reading', 'matching', 'waiting_quota')`, id, status)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return errCancelled
	}
	return nil
}

func (s *Service) logResult(ctx context.Context, err error) {
	e := LogEntry{Step: StepResult, Outcome: OutcomeOK, Detail: "ready to review"}
	var need *needsInput
	switch {
	case err == nil:
	case errors.As(err, &need):
		e.Outcome, e.Detail = OutcomeSkipped, "needs input: "+need.p.Detail
	case errors.Is(err, errCancelled):
		e.Outcome, e.Detail = OutcomeSkipped, "cancelled"
	default:
		e.Outcome, e.Detail = OutcomeError, err.Error()
	}
	s.trace(ctx, e)
}

// run reads the receipt and writes the matched lines.
func (s *Service) run(ctx context.Context, r row, prio llm.Priority) error {
	if err := s.stage(ctx, r.ID, capture.StatusReading); err != nil {
		return err
	}
	rc, viaLLM, err := s.read(ctx, r, prio)
	if err != nil {
		return err
	}
	rc = scrub(rc, s.d.Now())
	rc.Lines = placeDiscounts(rc.Lines)
	if !rc.IsReceipt {
		return &needsInput{probNotRecpt}
	}
	if len(rc.Lines) == 0 {
		return &needsInput{probNoLines}
	}
	if err := s.stage(ctx, r.ID, capture.StatusMatching); err != nil {
		return err
	}
	return s.write(ctx, r, rc, viaLLM)
}

// read is stage 1: the vision model when the mode allows and it has quota,
// else OCR with a text model or the splitter. viaLLM reports whether the
// lines' names came from a model.
func (s *Service) read(ctx context.Context, r row, prio llm.Priority) (Receipt, bool, error) {
	mode := SettingMode.Get(s.d.Settings)
	useLLM := FlagLLM.Get(s.d.Settings) && mode != ModeOCROnly && s.d.LLM != nil
	photos, err := s.photos(ctx, r.Refs)
	if err != nil {
		return Receipt{}, false, err
	}

	var visionErr error
	if useLLM && mode == ModeVision {
		rc, err := s.readVision(ctx, photos, prio)
		if err == nil {
			return rc, true, nil
		}
		if ctx.Err() != nil {
			return Receipt{}, false, err
		}
		visionErr = err
	}

	text, ocrErr := s.ocr(ctx, photos)
	if ocrErr != nil {
		if ctx.Err() != nil {
			return Receipt{}, false, ocrErr
		}
		switch {
		case visionErr == nil:
			// No vision try (AI off or OCR mode) and no OCR: nothing can read it.
			return Receipt{}, false, &needsInput{probNoReader}
		case errors.Is(visionErr, llm.ErrUnavailable) && s.quotaBack(ctx).IsZero():
			// No vision model at all (not configured or AI off), not just out of quota.
			return Receipt{}, false, &needsInput{probNoReader}
		}
		return Receipt{}, false, visionErr
	}
	text = redact(text)
	if !readable(text) {
		s.trace(ctx, LogEntry{Step: StepOCR, Outcome: OutcomeError, Detail: "no line with an item and a price in the OCR text"})
		if errors.Is(visionErr, llm.ErrUnavailable) && !s.quotaBack(ctx).IsZero() {
			return Receipt{}, false, visionErr // the vision model may still read it
		}
		return Receipt{}, false, &needsInput{probBlurry}
	}
	if useLLM {
		rc, err := s.readText(ctx, text, prio)
		if err == nil {
			return rc, true, nil
		}
		if ctx.Err() != nil {
			return Receipt{}, false, err
		}
	}
	rc := Split(text, s.d.Now())
	s.trace(ctx, LogEntry{Step: StepSplit, Outcome: OutcomeOK, Detail: fmt.Sprintf("%d lines from the OCR text by rules", len(rc.Lines)), Response: ptr(prettyAny(rc))})
	return rc, false, nil
}

func prettyAny(v any) string {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return ""
	}
	return string(b)
}

// photos checks the capture's photos and sniffs their types.
func (s *Service) photos(ctx context.Context, refs []string) ([]photo, error) {
	if len(refs) == 0 {
		return nil, &needsInput{probPhotoGone}
	}
	out := make([]photo, 0, len(refs))
	for _, ref := range refs {
		mt, err := sniff(ctx, s.d.Blobs, blob.Ref(ref))
		if errors.Is(err, blob.ErrNotFound) {
			return nil, &needsInput{probPhotoGone}
		}
		if err != nil {
			return nil, err
		}
		out = append(out, photo{Ref: blob.Ref(ref), MIME: mt})
	}
	return out, nil
}

func sniff(ctx context.Context, store blob.Store, ref blob.Ref) (string, error) {
	rc, err := store.Open(ctx, ref)
	if err != nil {
		return "", err
	}
	defer func() { _ = rc.Close() }()
	head := make([]byte, 512)
	n, err := io.ReadFull(rc, head)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return "", err
	}
	switch mt := http.DetectContentType(head[:n]); mt {
	case "image/jpeg", "image/png", "image/webp":
		return mt, nil
	default:
		return "", &needsInput{problem{"bad_photo", "A photo of this receipt isn't a JPEG, PNG or WebP image. Retake it."}}
	}
}

// ocr reads every photo with the OCR tool, top to bottom.
func (s *Service) ocr(ctx context.Context, photos []photo) (string, error) {
	if s.d.OCR == nil {
		return "", ErrNoOCR
	}
	var parts []string
	for i, p := range photos {
		data, err := readBlob(ctx, s.d.Blobs, p.Ref)
		if err != nil {
			return "", err
		}
		start := time.Now()
		text, err := s.d.OCR.Text(ctx, data)
		ms := int(time.Since(start).Milliseconds())
		e := LogEntry{Step: StepOCR, Outcome: OutcomeOK, Detail: fmt.Sprintf("photo %d of %d", i+1, len(photos)), LatencyMs: &ms}
		if err != nil {
			e.Outcome, e.Detail = OutcomeError, e.Detail+": "+err.Error()
			if errors.Is(err, ErrNoOCR) {
				e.Outcome = OutcomeSkipped
			}
			s.trace(ctx, e)
			return "", err
		}
		e.Response = ptr(redact(text))
		s.trace(ctx, e)
		parts = append(parts, text)
	}
	return strings.Join(parts, "\n"), nil
}

// maxPhotoBytes bounds one photo read into memory for OCR.
const maxPhotoBytes = 16 << 20

func readBlob(ctx context.Context, store blob.Store, ref blob.Ref) ([]byte, error) {
	rc, err := store.Open(ctx, ref)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rc.Close() }()
	return io.ReadAll(io.LimitReader(rc, maxPhotoBytes))
}

// write is stage 2: match the lines and put the capture in review, in one
// transaction under the household lock.
func (s *Service) write(ctx context.Context, r row, rc Receipt, viaLLM bool) error {
	var matchLog *LogEntry
	defer func() {
		if matchLog != nil {
			s.trace(ctx, *matchLog)
		}
	}()
	return pgx.BeginFunc(ctx, s.d.Pool, func(tx pgx.Tx) error {
		if err := syncdb.LockHousehold(ctx, tx, r.Household); err != nil {
			return err
		}
		var status string
		var store *uuid.UUID
		err := tx.QueryRow(ctx, `SELECT status, store_id FROM capture WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE`, r.ID).Scan(&status, &store)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && status != capture.StatusMatching) {
			return errCancelled
		}
		if err != nil {
			return err
		}
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM capture_line WHERE capture_id = $1`, r.ID).Scan(&n); err != nil {
			return err
		}
		if n > 0 { // written by an attempt whose status update was lost
			_, err := tx.Exec(ctx, `UPDATE capture SET status = 'review', error = NULL WHERE id = $1`, r.ID)
			return err
		}
		if store == nil { // the user didn't pick one: the printed store
			if store, err = householdStore(ctx, tx, r.Household, rc.Store); err != nil {
				return err
			}
		}
		m, err := newMatcher(ctx, tx, s.d.Resolver, r.Household, store)
		if err != nil {
			return err
		}
		start := time.Now()
		var lines []Matched
		counts := map[string]int{}
		for _, l := range rc.Lines {
			ml, err := m.match(ctx, l, viaLLM)
			if err != nil {
				return err
			}
			lines = append(lines, ml)
			counts[ml.Source]++
		}
		ms := int(time.Since(start).Milliseconds())
		// Logged after commit: the log row references the capture this
		// transaction holds.
		matchLog = &LogEntry{
			Step: StepMatch, Outcome: OutcomeOK, LatencyMs: &ms,
			Detail: fmt.Sprintf("%d lines: %d from memory, %d by rules, %d via AI, %d unmatched", len(lines),
				counts[SourceMemory], counts[SourceRule], counts[SourceLLM], counts[SourceNone]),
		}
		for i, l := range lines {
			if err := insertLine(ctx, tx, r.Household, r.ID, i+1, l); err != nil {
				return err
			}
		}
		var purchased *time.Time
		if t, err := time.ParseInLocation(time.DateOnly, rc.PurchasedAt, shopping.HouseholdZone); err == nil {
			// Noon local: the day is what matters, and noon survives any zone.
			t = t.Add(12 * time.Hour)
			purchased = &t
		}
		var total *int
		if rc.TotalCents > 0 {
			total = &rc.TotalCents
		}
		if _, err := tx.Exec(ctx, `UPDATE capture SET status = 'review', error = NULL, store_id = $2, store_text = $3,
			purchased_at = coalesce($4, purchased_at),
			summary = CASE WHEN $5::int IS NULL THEN summary ELSE summary || jsonb_build_object('total_cents', $5::int) END
			WHERE id = $1`, r.ID, store, nilIfEmpty(rc.Store), purchased, total); err != nil {
			return err
		}
		// Snapped after a trip without saying so: reconcile with that trip, so
		// what was ticked (and maybe put away) is never added twice.
		if _, err := capture.LinkTrip(ctx, tx, r.Household, r.ID); err != nil {
			return err
		}
		if err := capture.Reconcile(ctx, tx, r.Household, r.ID); err != nil {
			return err
		}
		return capture.RefreshSummary(ctx, tx, r.ID)
	})
}

// LineID is the id of a receipt capture's n-th line, derived so a retried
// write never doubles a line.
func LineID(capture uuid.UUID, n int) uuid.UUID {
	return uuid.NewSHA1(capture, fmt.Appendf(nil, "receipt.line.%d", n))
}

func insertLine(ctx context.Context, tx pgx.Tx, hh, captureID uuid.UUID, n int, l Matched) error {
	_, err := tx.Exec(ctx, `INSERT INTO capture_line (id, household_id, capture_id, n, raw, name, qty, unit, count, price_cents, kind,
			product_id, ingredient_id, match_source, match_confidence, location_id, split, state)
		VALUES ($1, $2, $3, $4, $5, $6, $7::text::numeric, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
		ON CONFLICT (id) DO NOTHING`,
		LineID(captureID, n), hh, captureID, n, l.Raw, l.Name, nilIfEmpty(l.Qty), nilIfEmpty(l.Unit), max(l.Count, 1), nonZero(l.PriceCents),
		l.Kind, l.Product, l.Ingredient, l.Source, l.Confidence, l.Location, l.Split, l.State)
	return err
}

func nonZero(n int) *int {
	if n == 0 {
		return nil
	}
	return &n
}
