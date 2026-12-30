package capture

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/syncdb"
)

// QueueName is the River queue receipt jobs run on.
const QueueName = "capture"

// maxGlobal is the receipt queue's worker count (architecture-m3 §6).
const maxGlobal = 4

// problem is what capture.error holds: a code for the client and a message
// for the user.
type problem struct {
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

// ReceiptOffDetail tells the user why FlagReceipt stopped a receipt and where
// the switch is.
const ReceiptOffDetail = "Reading receipts is turned off. An admin can turn it on under Admin → Capture, or you can type the items."

var (
	receiptOff         = problem{"receipt_off", ReceiptOffDetail}
	receiptUnavailable = problem{"receipt_unavailable", "Receipts can't be read yet. Type the items instead."}
)

// ReceiptArgs is the capture.receipt job: read one receipt capture.
type ReceiptArgs struct {
	CaptureID uuid.UUID `json:"capture_id" river:"unique"`
}

// Kind names the job in River's tables.
func (ReceiptArgs) Kind() string { return "capture.receipt" }

// InsertOpts keeps one live job per capture, on the capture queue.
func (ReceiptArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       QueueName,
		MaxAttempts: 3,
		UniqueOpts: river.UniqueOpts{ByArgs: true, ByState: []rivertype.JobState{
			rivertype.JobStateAvailable, rivertype.JobStatePending, rivertype.JobStateRetryable,
			rivertype.JobStateRunning, rivertype.JobStateScheduled,
		}},
	}
}

// ReceiptReader runs one attempt of reading a receipt capture (the receipt
// package's stage machine).
type ReceiptReader interface {
	ReadReceipt(ctx context.Context, job *river.Job[ReceiptArgs]) error
}

// ReceiptWorker reads receipts through Deps.Receipts. Without a reader it
// hands the capture back to the user ("Type the items instead").
type ReceiptWorker struct {
	river.WorkerDefaults[ReceiptArgs]
	s *Service
}

// Timeout bounds one attempt.
func (*ReceiptWorker) Timeout(*river.Job[ReceiptArgs]) time.Duration { return 5 * time.Minute }

// Work implements river.Worker.
func (w *ReceiptWorker) Work(ctx context.Context, job *river.Job[ReceiptArgs]) error {
	if w.s.d.Receipts == nil {
		return w.s.handBack(ctx, job.Args.CaptureID, receiptUnavailable)
	}
	return w.s.d.Receipts.ReadReceipt(ctx, job)
}

// NextRetry backs off 30 s, then 2 min.
func (*ReceiptWorker) NextRetry(job *river.Job[ReceiptArgs]) time.Time {
	return time.Now().Add(time.Duration(job.Attempt*job.Attempt) * 30 * time.Second)
}

// handBack moves a receipt that is still waiting to needs_input with p.
func (s *Service) handBack(ctx context.Context, id uuid.UUID, p problem) error {
	tx, err := s.d.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var hh uuid.UUID
	err = tx.QueryRow(ctx, `SELECT household_id FROM capture WHERE id = $1`, id).Scan(&hh)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := syncdb.LockHousehold(ctx, tx, hh); err != nil {
		return err
	}
	raw, _ := json.Marshal(p)
	if _, err := tx.Exec(ctx, `UPDATE capture SET status = 'needs_input', error = $2
		WHERE id = $1 AND deleted_at IS NULL AND status IN ('queued', 'reading', 'matching', 'waiting_quota')`, id, raw); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Registrar adds the receipt worker to a jobs.Deps.
func (s *Service) Registrar() func(*river.Workers) error {
	return func(ws *river.Workers) error { return river.AddWorkerSafely(ws, &ReceiptWorker{s: s}) }
}

// Queues is the capture queue for jobs.Deps.
func Queues() map[string]river.QueueConfig {
	return map[string]river.QueueConfig{QueueName: {MaxWorkers: maxGlobal}}
}

// ErrNotAttached means a receipt capture was created before Attach.
var ErrNotAttached = errors.New("capture: not attached to the job client")

func (s *Service) enqueue(ctx context.Context, tx pgx.Tx, id uuid.UUID) error {
	return EnqueueReceipt(ctx, s.client, tx, id)
}

// EnqueueReceipt queues the receipt job for capture id in tx.
func EnqueueReceipt(ctx context.Context, client *jobs.Client, tx pgx.Tx, id uuid.UUID) error {
	if client == nil {
		return ErrNotAttached
	}
	res, err := client.InsertTx(ctx, tx, ReceiptArgs{CaptureID: id}, nil)
	if err != nil {
		return fmt.Errorf("queue receipt: %w", err)
	}
	// A live job already holds the capture: a snoozed or retrying one would
	// otherwise wait out its backoff, so run it now.
	if res.UniqueSkippedAsDuplicate && res.Job != nil && (res.Job.State == rivertype.JobStateScheduled || res.Job.State == rivertype.JobStateRetryable) {
		if _, err := client.JobRetryTx(ctx, tx, res.Job.ID); err != nil {
			return fmt.Errorf("queue receipt: %w", err)
		}
	}
	return nil
}
