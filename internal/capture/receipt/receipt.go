// Package receipt reads receipt photos into capture lines (architecture-m3
// §6): the capture.receipt job reads the photo (vision LLM, else Tesseract
// OCR with a text LLM or the rule-based splitter), matches each line to a
// household product (learned aliases, the abbreviation dictionary, product
// names, the M1 resolver) and leaves the capture in review. Adding lines
// teaches receipt_alias, so the next receipt from the store matches from
// memory.
package receipt

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/capture"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/media"
	"github.com/a-jay98/stockpot/internal/settings"
)

// Reading modes (setting capture.receipt_mode).
const (
	ModeVision  = "vision"   // photo to the vision model, OCR as the fallback
	ModeOCRText = "ocr_text" // OCR on the server, only the text to a text model
	ModeOCROnly = "ocr_only" // OCR and rules, no LLM
)

// Settings and flags.
var (
	FlagLLM = settings.Define(settings.Def[bool]{
		Key:         "flag.receipt_llm",
		Default:     true,
		Description: "Receipts: use AI to read them (vision or text model, per capture.receipt_mode). Off: OCR and rules only; unmatched lines are left for the user.",
	})
	SettingMode = settings.Define(settings.Def[string]{
		Key:         "capture.receipt_mode",
		Default:     ModeVision,
		Options:     []string{ModeVision, ModeOCRText, ModeOCROnly},
		Description: "How receipts are read: vision (the photo goes to the vision model, OCR when it has no quota), ocr_text (OCR here, only the text goes to a text model, payment lines removed) or ocr_only (no AI).",
	})
	SettingPhotoDays = settings.Define(settings.Def[int]{
		Key:         "retention.receipt_photo_days",
		Default:     0,
		Validate:    settings.Between(0, 3650),
		Description: "Days to keep receipt photos after the receipt is added or cancelled. 0 keeps them (backups include them).",
	})
	SettingLogDays = settings.Define(settings.Def[int]{
		Key:         "retention.capture_log_days",
		Default:     30,
		Validate:    settings.Between(1, 3650),
		Description: "Days to keep the receipt reading log (prompts, AI replies, OCR text).",
	})
)

// LLM features (architecture-m3 §11).
var (
	FeatureVision = llm.Feature{Name: "capture_receipt", CacheTTL: 30 * 24 * time.Hour}
	FeatureText   = llm.Feature{Name: "capture_receipt_text", CacheTTL: 30 * 24 * time.Hour}
)

// LLM is the part of llm.Router the reader uses.
type LLM interface {
	Complete(ctx context.Context, req llm.Request) (llm.Response, error)
}

var _ LLM = (*llm.Router)(nil)

// Deps are what the reader needs.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	LLM      LLM
	Blobs    blob.Store
	// Photos lets go of photos past retention.receipt_photo_days.
	Photos *media.Service
	// OCR reads photos without an LLM; nil means no OCR.
	OCR OCR
	// Resolver matches expanded names to ingredients.
	Resolver catalog.Resolver
	// Now defaults to time.Now.
	Now func() time.Time
}

// maxPerHousehold is how many receipts of one household are read at once.
const maxPerHousehold = 2

// Service reads receipts and remembers receipt lines.
type Service struct {
	d      Deps
	client *jobs.Client

	mu      sync.Mutex
	running map[uuid.UUID]int
}

var (
	_ capture.ReceiptReader = (*Service)(nil)
	_ capture.AliasLearner  = (*Service)(nil)
)

// New returns a reader over d.
func New(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{d: d, running: map[uuid.UUID]int{}}
}

// Attach gives the service the job client admin retries enqueue on.
func (s *Service) Attach(client *jobs.Client) { s.client = client }

func (s *Service) acquire(hh uuid.UUID) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running[hh] >= maxPerHousehold {
		return false
	}
	s.running[hh]++
	return true
}

func (s *Service) release(hh uuid.UUID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running[hh]--; s.running[hh] <= 0 {
		delete(s.running, hh)
	}
}
