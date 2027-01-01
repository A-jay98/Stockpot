// Package commands is the write path of the sync engine: every offline-capable
// write is a command with a client-generated id, applied exactly once in its
// own transaction under the household's write lock.
package commands

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/syncdb"
)

// Problem codes a handler can reject a command with. The client shows them
// in the "Couldn't sync" sheet.
const (
	CodeGone      = "gone"      // the row it targets was deleted
	CodeInvalid   = "invalid"   // the payload is not acceptable
	CodeForbidden = "forbidden" // the caller may not do this
)

// Error is a rejection a handler returns: the command is recorded as
// rejected, its changes roll back, and a retry of the same id answers the
// same way. Any other error aborts the request (HTTP 500) and nothing is
// recorded, so the client retries.
type Error struct{ Code, Detail string }

func (e *Error) Error() string { return e.Code + ": " + e.Detail }

// Gone rejects a command whose target was deleted.
func Gone(format string, a ...any) error { return &Error{CodeGone, fmt.Sprintf(format, a...)} }

// Invalid rejects a command with an unacceptable payload.
func Invalid(format string, a ...any) error { return &Error{CodeInvalid, fmt.Sprintf(format, a...)} }

// Forbidden rejects a command the caller may not issue.
func Forbidden(format string, a ...any) error {
	return &Error{CodeForbidden, fmt.Sprintf(format, a...)}
}

type idKey struct{}

// ID is the id of the command a handler is applying, for ledgers that link
// their rows back to it.
func ID(ctx context.Context) (uuid.UUID, bool) {
	id, ok := ctx.Value(idKey{}).(uuid.UUID)
	return id, ok
}

// Handler applies one decoded command inside tx (a savepoint of the
// command's transaction). The household comes from identity.HouseholdID(ctx).
type Handler[P any] func(ctx context.Context, tx pgx.Tx, p P) error

type entry func(ctx context.Context, tx pgx.Tx, raw json.RawMessage) (after any, err error)

// Registry maps command types to handlers.
type Registry struct {
	mu       sync.RWMutex
	handlers map[string]entry
}

// NewRegistry returns an empty registry.
func NewRegistry() *Registry { return &Registry{handlers: map[string]entry{}} }

// Register adds the handler for typ (e.g. "inventory.stock.consume", which
// is also its audit action). Payloads are decoded strictly: unknown fields
// are rejected. It panics on a duplicate type, a wiring bug.
func Register[P any](r *Registry, typ string, h Handler[P]) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, dup := r.handlers[typ]; dup {
		panic("commands: duplicate command type " + typ)
	}
	r.handlers[typ] = func(ctx context.Context, tx pgx.Tx, raw json.RawMessage) (any, error) {
		var p P
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&p); err != nil {
			return nil, Invalid("payload: %v", err)
		}
		if _, err := dec.Token(); !errors.Is(err, io.EOF) {
			return nil, Invalid("payload: trailing data")
		}
		return p, h(ctx, tx, p)
	}
}

// Types lists the registered command types.
func (r *Registry) Types() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]string, 0, len(r.handlers))
	for t := range r.handlers {
		out = append(out, t)
	}
	return out
}

// Command is one entry of a POST /v1/commands batch.
type Command struct {
	ID         uuid.UUID       `json:"id"`
	Type       string          `json:"type"`
	Payload    json.RawMessage `json:"payload"`
	ClientTime time.Time       `json:"clientTime"`
}

// Status of one command in the response.
const (
	StatusApplied   = "applied"
	StatusDuplicate = "duplicate"
	StatusRejected  = "rejected"
)

// Result is the outcome of one command.
type Result struct {
	ID      uuid.UUID
	Status  string
	Problem *Error
	// Value is what an Action's function returned, as JSON; on a replay, the
	// answer saved the first time. Nil for plain commands.
	Value json.RawMessage
}

// Service applies command batches.
type Service struct {
	pool *pgxpool.Pool
	reg  *Registry
}

// NewService returns a service over reg.
func NewService(pool *pgxpool.Pool, reg *Registry) *Service { return &Service{pool: pool, reg: reg} }

// ErrHouseholdMismatch means the batch was written for a household other than
// the session's active one (the user switched households in between).
var ErrHouseholdMismatch = errors.New("commands: batch is for another household")

// Apply runs cmds in order, each in its own transaction, and returns one
// result per command. household is the one the client queued them under; it
// must be the session's active household or nothing is applied. On an
// unexpected error it returns the results so far plus the error; commands
// after it were not attempted.
func (s *Service) Apply(ctx context.Context, household uuid.UUID, cmds []Command) ([]Result, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	if hh != household {
		return nil, ErrHouseholdMismatch
	}
	p := identity.PrincipalFrom(ctx)
	out := make([]Result, 0, len(cmds))
	for _, c := range cmds {
		r, err := s.applyOne(ctx, hh, p.UserID, c)
		if err != nil {
			return out, fmt.Errorf("command %s (%s): %w", c.ID, c.Type, err)
		}
		out = append(out, r)
	}
	return out, nil
}

func (s *Service) applyOne(ctx context.Context, hh, user uuid.UUID, c Command) (Result, error) {
	return s.once(ctx, hh, user, c, "", func(ctx context.Context, sp pgx.Tx) (any, any, error) {
		after, err := s.reg.run(ctx, sp, c.Type, c.Payload)
		return after, nil, err
	})
}

// Action is a write that isn't one registered command: a public API request,
// which may look things up and run several commands.
type Action struct {
	// ID makes it happen once: a second Do with the same ID answers what the
	// first one did.
	ID uuid.UUID
	// Type is its audit action ("api.list.add").
	Type string
	// Request fingerprints what was asked for (a hash). A replay with another
	// fingerprint is ErrReused instead of an answer to a different question.
	Request string
	// Audit is the payload the audit event shows. Never secrets.
	Audit any
}

// ErrReused means an Action's ID was already used for something else.
var ErrReused = errors.New("commands: id already used for another request")

// saved is applied_command.result.
type saved struct {
	Request string          `json:"request"`
	Result  json.RawMessage `json:"result,omitempty"`
}

// Do runs fn like a command of the active household: once per a.ID, in one
// transaction under the household's write lock, all or nothing, audited as
// a.Type. fn's result is saved as JSON and returned again on a replay
// (StatusDuplicate). An *Error from fn is recorded and returned as
// StatusRejected; any other error aborts and records nothing. Inside fn,
// Run applies registered commands on the same transaction.
func (s *Service) Do(ctx context.Context, a Action, fn func(ctx context.Context, tx pgx.Tx) (any, error)) (Result, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return Result{}, err
	}
	c := Command{ID: a.ID, Type: a.Type}
	r, err := s.once(ctx, hh, identity.PrincipalFrom(ctx).UserID, c, a.Request, func(ctx context.Context, sp pgx.Tx) (any, any, error) {
		v, err := fn(ctx, sp)
		return a.Audit, v, err
	})
	if err != nil {
		return Result{}, fmt.Errorf("action %s (%s): %w", a.ID, a.Type, err)
	}
	return r, nil
}

// Run applies a registered command inside a Do function, on its transaction.
// It is part of that action: no applied_command row or audit event of its
// own, and its rejection (*Error) undoes nothing by itself, so return it.
func (s *Service) Run(ctx context.Context, tx pgx.Tx, typ string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = s.reg.run(ctx, tx, typ, raw)
	return err
}

// once records c and runs fn in a savepoint, unless c.ID was seen before.
// fn returns the audit payload and, for actions, the result to save.
func (s *Service) once(ctx context.Context, hh, user uuid.UUID, c Command, request string,
	fn func(ctx context.Context, sp pgx.Tx) (after, result any, err error),
) (Result, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := syncdb.LockHousehold(ctx, tx, hh); err != nil {
		return Result{}, err
	}

	tag, err := tx.Exec(ctx, `INSERT INTO applied_command (id, household_id, user_id, type, client_time, result)
		VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`, c.ID, hh, user, c.Type, nullTime(c.ClientTime), savedJSON(request, nil))
	if err != nil {
		return Result{}, err
	}
	if tag.RowsAffected() == 0 {
		return s.replay(ctx, tx, hh, c, request)
	}

	ctx = context.WithValue(ctx, idKey{}, c.ID)
	sp, err := tx.Begin(ctx) // savepoint: a rejection discards the handler's partial writes
	if err != nil {
		return Result{}, err
	}
	after, value, err := fn(withClientTime(ctx, c.ClientTime), sp)
	var rej *Error
	var pgErr *pgconn.PgError
	switch {
	case errors.As(err, &pgErr) && (strings.HasPrefix(pgErr.Code, "22") || strings.HasPrefix(pgErr.Code, "23")):
		// Data exceptions and integrity violations are the payload's fault, and retrying
		// can't help: reject, so one bad command never wedges the client's queue.
		_ = sp.Rollback(ctx)
		return s.reject(ctx, tx, c, &Error{CodeInvalid, "the change conflicts with existing data"})
	case errors.As(err, &rej):
		_ = sp.Rollback(ctx)
		return s.reject(ctx, tx, c, rej)
	case err != nil:
		_ = sp.Rollback(ctx)
		return Result{}, err
	}
	if err := sp.Commit(ctx); err != nil {
		return Result{}, err
	}
	out := Result{ID: c.ID, Status: StatusApplied}
	if value != nil {
		if out.Value, err = json.Marshal(value); err != nil {
			return Result{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE applied_command SET result = $2 WHERE id = $1`, c.ID, savedJSON(request, out.Value)); err != nil {
			return Result{}, err
		}
	}
	if err := audit.Record(ctx, tx, c.Type, audit.Target{Type: "command", ID: c.ID.String()}, nil, after); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return out, nil
}

// savedJSON is the applied_command.result value, NULL when there is nothing
// to remember.
func savedJSON(request string, result json.RawMessage) []byte {
	if request == "" && result == nil {
		return nil
	}
	b, _ := json.Marshal(saved{Request: request, Result: result})
	return b
}

// run decodes raw and calls typ's handler.
func (r *Registry) run(ctx context.Context, tx pgx.Tx, typ string, raw json.RawMessage) (any, error) {
	r.mu.RLock()
	h := r.handlers[typ]
	r.mu.RUnlock()
	if h == nil {
		return nil, Invalid("unknown command type %s", typ)
	}
	return h(ctx, tx, raw)
}

// reject records the rejection (the handler's writes are already undone) and commits.
func (s *Service) reject(ctx context.Context, tx pgx.Tx, c Command, e *Error) (Result, error) {
	prob, _ := json.Marshal(e)
	if _, err := tx.Exec(ctx, `UPDATE applied_command SET status = 'rejected', problem = $2 WHERE id = $1`, c.ID, prob); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return Result{ID: c.ID, Status: StatusRejected, Problem: e}, nil
}

// replay answers a command id seen before.
func (*Service) replay(ctx context.Context, tx pgx.Tx, hh uuid.UUID, c Command, request string) (Result, error) {
	var (
		owner  uuid.UUID
		typ    string
		status string
		prob   []byte
		result []byte
	)
	if err := tx.QueryRow(ctx, `SELECT household_id, type, status, problem, result FROM applied_command WHERE id = $1`, c.ID).Scan(&owner, &typ, &status, &prob, &result); err != nil {
		return Result{}, err
	}
	var old saved
	if result != nil {
		if err := json.Unmarshal(result, &old); err != nil {
			return Result{}, err
		}
	}
	if request != "" && (owner != hh || typ != c.Type || old.Request != request) {
		return Result{}, ErrReused
	}
	if owner != hh {
		return Result{ID: c.ID, Status: StatusRejected, Problem: &Error{CodeInvalid, "command id already used"}}, nil
	}
	if status == StatusRejected {
		var e Error
		_ = json.Unmarshal(prob, &e)
		return Result{ID: c.ID, Status: StatusRejected, Problem: &e}, nil
	}
	return Result{ID: c.ID, Status: StatusDuplicate, Value: old.Result}, nil
}

func nullTime(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

// MarshalJSON renders the problem as {code, detail}.
func (e *Error) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	}{e.Code, e.Detail})
}

// UnmarshalJSON reads what MarshalJSON wrote.
func (e *Error) UnmarshalJSON(b []byte) error {
	var v struct{ Code, Detail string }
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	e.Code, e.Detail = v.Code, v.Detail
	return nil
}

// CheckOwned is for create handlers that insert with ON CONFLICT (id) DO NOTHING:
// when nothing was inserted, the id must already belong to this household
// (a replay, fine) and not to another one (rejected, never silently "applied").
// table is a trusted constant.
func CheckOwned(ctx context.Context, tx pgx.Tx, table string, id, household uuid.UUID) error {
	var owner *uuid.UUID // NULL for global rows
	err := tx.QueryRow(ctx, "SELECT household_id FROM "+table+" WHERE id = $1", id).Scan(&owner)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if owner == nil || *owner != household {
		return Invalid("id already in use")
	}
	return nil
}

type clientTimeKey struct{}

func withClientTime(ctx context.Context, t time.Time) context.Context {
	return context.WithValue(ctx, clientTimeKey{}, t)
}

// maxClientSkew bounds how far back a client's clock is trusted: an offline
// shopping trip syncs within days, anything older is treated as unreliable.
const maxClientSkew = 7 * 24 * time.Hour

// ClientTime is when the user performed the command being applied, clamped to
// [now - 7 days, now]; it is the time of application when the client sent
// none. Handlers use it for events that happened offline (a purchase).
func ClientTime(ctx context.Context) time.Time {
	now := time.Now()
	t, _ := ctx.Value(clientTimeKey{}).(time.Time)
	if t.IsZero() || t.After(now) {
		return now
	}
	if t.Before(now.Add(-maxClientSkew)) {
		return now.Add(-maxClientSkew)
	}
	return t
}
