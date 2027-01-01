// Package capture is fast capture's core (architecture-m3 §4): every way of
// getting food in (receipt photo, typed or dictated list, barcode scans)
// becomes a capture with lines, reviewed in one list and added by one
// capture.commit, which capture.undo reverses within 24 hours.
package capture

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/settings"
)

// FlagReceipt gates receipt reading. Off, new receipts go straight to
// needs_input ("Type the items instead").
var FlagReceipt = settings.Define(settings.Def[bool]{
	Key:         "flag.capture_receipt",
	Default:     true,
	Description: "Receipt photos: read them on the server and match the lines to products. Off: receipts ask the user to type the items.",
})

// Kinds of capture.
const (
	KindReceipt = "receipt"
	KindText    = "text"
	KindVoice   = "voice"
	KindBarcode = "barcode"
)

// Statuses of capture.
const (
	StatusQueued       = "queued"
	StatusReading      = "reading"
	StatusMatching     = "matching"
	StatusReview       = "review"
	StatusCommitted    = "committed"
	StatusFailed       = "failed"
	StatusNeedsInput   = "needs_input"
	StatusWaitingQuota = "waiting_quota"
	StatusCancelled    = "cancelled"
)

// Line states.
const (
	StateProposed = "proposed"
	StateNeedsYou = "needs_you"
	StateSkipped  = "skipped"
	StateAdded    = "added"
	// StateRecorded: a saved receipt's line kept for its price; it changed
	// nothing in the kitchen or on the list.
	StateRecorded = "recorded"
)

// UndoWindow is how long after a commit undo is offered and accepted. A
// receipt can be undone any time: what was used or changed since stays.
const UndoWindow = 24 * time.Hour

// AliasLearner remembers which product a receipt line is (receipt_alias,
// m3-3), so the next receipt from that store matches it from memory. Commit
// calls it for every receipt line it adds: adding is the user's confirmation.
type AliasLearner interface {
	LearnReceiptLine(ctx context.Context, tx pgx.Tx, hh uuid.UUID, store *uuid.UUID, raw string, product uuid.UUID) error
}

type noAliases struct{}

func (noAliases) LearnReceiptLine(context.Context, pgx.Tx, uuid.UUID, *uuid.UUID, string, uuid.UUID) error {
	return nil
}

// Deps are what captures need.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	// Resolver links products created from capture lines to ingredients.
	Resolver catalog.Resolver
	// Aliases learns receipt lines (receipt.Service); nil learns nothing.
	Aliases AliasLearner
	// Receipts reads receipt captures (receipt.Service); nil hands every
	// receipt back to the user.
	Receipts ReceiptReader
}

// Service owns the capture commands and the receipt job.
type Service struct {
	d      Deps
	client *jobs.Client
}

// New returns a service over d.
func New(d Deps) *Service {
	if d.Aliases == nil {
		d.Aliases = noAliases{}
	}
	return &Service{d: d}
}

// Attach gives the service the job client receipt captures enqueue on. Call
// once, after the client is built and before serving.
func (s *Service) Attach(client *jobs.Client) { s.client = client }

// Register adds the capture commands to r.
func (s *Service) Register(r *commands.Registry) {
	commands.Register(r, "capture.create", s.create)
	commands.Register(r, "capture.line.update", s.lineUpdate)
	commands.Register(r, "capture.line.add", s.lineAdd)
	commands.Register(r, "capture.cancel", s.cancel)
	commands.Register(r, "capture.delete", s.delete)
	commands.Register(r, "capture.store.set", s.storeSet)
	commands.Register(r, "capture.commit", s.commit)
	commands.Register(r, "capture.undo", s.undo)
	commands.Register(r, "capture.receipt.read", s.receiptRead)
	commands.Register(r, "capture.receipt.match", s.receiptMatch)
	commands.Register(r, "capture.receipt.save", s.receiptSave)
	commands.Register(r, "capture.price.fix", s.priceFix)
}

// Derived ids: the client's optimistic commit writes the same rows the server
// does (web/src/features/capture/ids.ts mirrors these).

// ItemID is the stock item a line adds (the whole pack, before any split).
func ItemID(line uuid.UUID) uuid.UUID { return uuid.NewSHA1(line, []byte("capture.item")) }

// PartID is the i-th (1-based) portion a split line cuts.
func PartID(line uuid.UUID, i int) uuid.UUID {
	return uuid.NewSHA1(line, fmt.Appendf(nil, "capture.part.%d", i))
}

// ProductID is the id a line's new product is created under.
func ProductID(line uuid.UUID) uuid.UUID { return uuid.NewSHA1(line, []byte("capture.product")) }

// BarcodeID is the product_barcode row a scanned line creates on commit.
func BarcodeID(line uuid.UUID) uuid.UUID { return uuid.NewSHA1(line, []byte("capture.barcode")) }

// ReopenedID is the line that takes line's place when its receipt is undone.
// A new id, so saving again adds new stock under new derived ids.
func ReopenedID(line uuid.UUID) uuid.UUID { return uuid.NewSHA1(line, []byte("capture.reopen")) }

// EventID is the stock event op ("add", "split", "undo") writes for item.
func EventID(item uuid.UUID, op string) uuid.UUID { return uuid.NewSHA1(item, []byte("capture."+op)) }
