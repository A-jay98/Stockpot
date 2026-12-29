package llm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/reqctx"
)

// The LLM log (table llm_log) keeps what every request asked and got back,
// so the admin can read it as a conversation and still reach the exact
// bodies. Writing it never fails a request. API keys are never in it.

// Outcomes of a logged request.
const (
	LogOK          = statusOK
	LogBadOutput   = statusBadOutput
	LogUnavailable = "unavailable"
	LogDeferred    = "deferred"
	LogCancelled   = "cancelled"
	LogError       = statusError
)

// attemptSkipped marks a provider that was not called.
const attemptSkipped = "skipped"

const (
	maxAsk     = 2000
	maxLogText = 256 << 10 // per message, reply or body
	withheld   = "(left out: this feature strips private data from replies, and this one could not be read)"
)

// LogNote says what a feature did with (part of) a reply.
type LogNote struct {
	OK   bool   `json:"ok"`
	Text string `json:"text"`
}

// LogAttempt is one provider tried or skipped.
type LogAttempt struct {
	Provider string `json:"provider"`
	Model    string `json:"model,omitempty"`
	// Status is an llm_call status, or skipped.
	Status    string `json:"status"`
	Error     string `json:"error,omitempty"`
	LatencyMs int64  `json:"latency_ms,omitempty"`
	TokensIn  int    `json:"tokens_in,omitempty"`
	TokensOut int    `json:"tokens_out,omitempty"`
}

// LogBody is what went over the wire in one attempt, with images and audio
// replaced by their size.
type LogBody struct {
	Request  string `json:"request,omitempty"`
	Response string `json:"response,omitempty"`
}

// LogMessage is one message of the prompt.
type LogMessage struct {
	Role   Role     `json:"role"`
	Text   string   `json:"text"`
	Images []string `json:"images,omitempty"` // blob refs
}

// LogRequest is the request as the feature made it.
type LogRequest struct {
	Messages    []LogMessage    `json:"messages"`
	Schema      json.RawMessage `json:"schema,omitempty"`
	SchemaName  string          `json:"schema_name,omitempty"`
	MaxTokens   int             `json:"max_tokens,omitempty"`
	Temperature *float64        `json:"temperature,omitempty"`
	Provider    string          `json:"provider,omitempty"` // pinned
}

// LogEntry is one logged request. Request and Raw are only read by LogEntry.
type LogEntry struct {
	ID          int64
	Time        time.Time
	Feature     string
	Ask         string
	Status      string
	Problem     bool
	Provider    string
	Model       string
	Cached      bool
	Background  bool
	UserID      *uuid.UUID
	UserName    string
	HouseholdID *uuid.UUID
	RequestID   string
	LatencyMs   int
	TokensIn    int
	TokensOut   int
	Error       string
	Reply       string
	Notes       []LogNote
	Names       map[string]string
	Attempts    []LogAttempt
	Request     *LogRequest
	Raw         []LogBody
}

// LogRef points at the log entry of a response, so the feature can add what
// it did with the reply. The zero value does nothing.
type LogRef struct {
	id   int64
	pool *pgxpool.Pool
}

// Note adds to the log what came of the reply: ok=false when (part of) it
// could not be used, with why in text.
func (l LogRef) Note(ctx context.Context, notes ...LogNote) {
	if l.pool == nil || len(notes) == 0 {
		return
	}
	bad := false
	for i, n := range notes {
		notes[i].Text = logText(n.Text, maxAsk)
		bad = bad || !n.OK
	}
	b, err := json.Marshal(notes)
	if err != nil {
		return
	}
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if _, err := l.pool.Exec(wctx, `UPDATE llm_log SET notes = notes || $2::jsonb, problem = problem OR $3 WHERE id = $1`,
		l.id, string(b), bad); err != nil {
		slog.WarnContext(ctx, "llm: log note", "err", err)
	}
}

// exchange collects a log entry while a request runs.
type exchange struct {
	e        LogEntry
	start    time.Time
	sanitize bool // replies may hold data that must not be stored
}

func (x *exchange) skip(provider, why string) {
	x.e.Attempts = append(x.e.Attempts, LogAttempt{Provider: provider, Status: attemptSkipped, Error: logText(why, maxAsk)})
	x.e.Raw = append(x.e.Raw, LogBody{})
}

func (x *exchange) attempt(provider, model string, resp Response, w *wire, err error) {
	a := LogAttempt{
		Provider: provider, Model: model, Status: statusOf(err), LatencyMs: resp.Latency.Milliseconds(),
		TokensIn: resp.Usage.InputTokens, TokensOut: resp.Usage.OutputTokens,
	}
	if err != nil {
		a.Error = logText(err.Error(), maxAsk)
	}
	body := LogBody{Request: logText(string(w.request), maxLogText), Response: logText(string(w.response), maxLogText)}
	if x.sanitize && body.Response != "" {
		// The body holds the reply as the model sent it.
		body.Response = "(left out: this feature strips private data from replies before they are stored)"
	}
	x.e.Attempts = append(x.e.Attempts, a)
	x.e.Raw = append(x.e.Raw, body)
	if resp.Text != "" || x.e.Reply == "" {
		x.e.Provider, x.e.Model = provider, model // whose reply is shown
	}
	x.e.TokensIn += resp.Usage.InputTokens
	x.e.TokensOut += resp.Usage.OutputTokens
	// The last reply seen, also an unusable one: it is the first thing to
	// look at when something went wrong.
	switch {
	case resp.JSON != nil: // sanitized by the router
		x.e.Reply = string(resp.JSON)
	case resp.Text == "":
	case x.sanitize:
		x.e.Reply = withheld
	default:
		x.e.Reply = resp.Text
	}
}

func (x *exchange) answer(resp Response) {
	x.e.Provider, x.e.Model, x.e.Cached = resp.Provider, resp.Model, resp.Cached
	x.e.Reply = resp.Text
	if resp.JSON != nil {
		x.e.Reply = string(resp.JSON)
	}
}

func newExchange(f Feature, prio Priority, ask string, names map[string]string, req LogRequest, now time.Time) *exchange {
	for i := range req.Messages {
		req.Messages[i].Text = logText(req.Messages[i].Text, maxLogText)
	}
	if strings.TrimSpace(ask) == "" {
		// No plain question: the last thing said to the model is the closest.
		for _, m := range slices.Backward(req.Messages) {
			if m.Role == RoleUser {
				ask = m.Text
				break
			}
		}
	}
	if !json.Valid(req.Schema) {
		req.Schema = nil
	}
	return &exchange{start: now, e: LogEntry{
		Time: now, Feature: f.Name, Ask: logText(strings.TrimSpace(ask), maxAsk), Background: prio == Background, Names: names, Request: &req,
	}}
}

func chatExchange(req *Request, now time.Time) *exchange {
	lr := LogRequest{Schema: req.Schema, SchemaName: req.SchemaName, MaxTokens: req.MaxTokens, Temperature: req.Temperature, Provider: req.Provider}
	for _, m := range req.Messages {
		lm := LogMessage{Role: m.Role, Text: m.Text}
		for _, i := range m.Images {
			lm.Images = append(lm.Images, string(i.Ref))
		}
		lr.Messages = append(lr.Messages, lm)
	}
	x := newExchange(req.Feature, req.Priority, req.Ask, req.Names, lr, now)
	x.sanitize = req.Sanitize != nil
	return x
}

func transcribeExchange(req *TranscribeRequest, now time.Time) *exchange {
	text := fmt.Sprintf("(recording %s, %d KB)", req.Filename, len(req.Audio)>>10)
	if req.Prompt != "" {
		text += "\nSpelling hints: " + req.Prompt
	}
	ask := req.Ask
	if ask == "" {
		ask = "Write down what is said in this recording"
	}
	return newExchange(req.Feature, req.Priority, ask, nil,
		LogRequest{Messages: []LogMessage{{Role: RoleUser, Text: text}}, Provider: req.Provider}, now)
}

func logStatus(err error) string {
	switch {
	case err == nil:
		return LogOK
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return LogCancelled
	case errors.Is(err, ErrDeferred):
		return LogDeferred
	case errors.Is(err, ErrUnavailable):
		return LogUnavailable
	case errors.Is(err, ErrBadOutput):
		return LogBadOutput
	default:
		return LogError
	}
}

// writeLog stores x and returns a reference to it (zero when that failed).
func (r *Router) writeLog(ctx context.Context, x *exchange, callErr error) LogRef {
	e := &x.e
	e.Status = logStatus(callErr)
	if callErr != nil {
		e.Error = logText(callErr.Error(), maxAsk)
	}
	var requestID *string
	if info := reqctx.From(ctx); info != nil {
		e.UserID, e.HouseholdID, requestID = nonNil(info.UserID), nonNil(info.HouseholdID), nilIfEmpty(info.RequestID)
	}
	if e.Names == nil {
		e.Names = map[string]string{}
	}
	if e.Attempts == nil {
		e.Attempts, e.Raw = []LogAttempt{}, []LogBody{}
	}
	names := make(map[string]string, len(e.Names))
	for k, v := range e.Names {
		names[logText(k, 100)] = logText(v, 300)
	}
	docs := make([]string, 0, 4)
	for _, v := range []any{names, e.Attempts, e.Request, e.Raw} {
		b, err := json.Marshal(v)
		if err != nil {
			slog.ErrorContext(ctx, "llm: log encode", "err", err)
			return LogRef{}
		}
		docs = append(docs, string(b))
	}
	// Log even when the caller's context ended mid-flight.
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var id int64
	err := r.pool.QueryRow(wctx, `INSERT INTO llm_log (time, feature, ask, status, problem, provider, model, cached, background,
			user_id, household_id, request_id, latency_ms, tokens_in, tokens_out, error, reply, names, attempts, request, raw)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19::jsonb, $20::jsonb, $21::jsonb)
		RETURNING id`,
		e.Time, e.Feature, e.Ask, e.Status, callErr != nil, nilIfEmpty(e.Provider), nilIfEmpty(e.Model), e.Cached, e.Background,
		e.UserID, e.HouseholdID, requestID, clampInt32(int(r.now().Sub(x.start).Milliseconds())), clampInt32(e.TokensIn), clampInt32(e.TokensOut),
		nilIfEmpty(e.Error), nilIfEmpty(logText(e.Reply, maxLogText)), docs[0], docs[1], docs[2], docs[3]).Scan(&id)
	if err != nil {
		slog.ErrorContext(ctx, "llm: log write failed", "err", err)
		return LogRef{}
	}
	return LogRef{id: id, pool: r.pool}
}

// logText makes s storable: no NUL (Postgres refuses it), valid UTF-8, at
// most limit bytes.
func logText(s string, limit int) string {
	s = strings.ToValidUTF8(strings.ReplaceAll(s, "\x00", ""), "\uFFFD")
	if len(s) <= limit {
		return s
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "… (cut)"
}

func nilIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// wire is what a provider sent and received, filled in through its context.
type wire struct{ request, response []byte }

type wireKey struct{}

func withWire(ctx context.Context) (context.Context, *wire) {
	w := &wire{}
	return context.WithValue(ctx, wireKey{}, w), w
}

// LogWire hands the bodies of a provider's HTTP exchange to the log. Adapters
// call it with the API key and binary content already taken out; nil leaves a
// side as it was.
func LogWire(ctx context.Context, request, response []byte) {
	w, _ := ctx.Value(wireKey{}).(*wire)
	if w == nil {
		return
	}
	if request != nil {
		w.request = request
	}
	if response != nil {
		w.response = response
	}
}

// ---- reading --------------------------------------------------------------

// ErrLogNotFound means there is no log entry with that id (or it was pruned).
var ErrLogNotFound = errors.New("llm log entry not found")

// LogQuery filters the log.
type LogQuery struct {
	// Text is looked for in the question, reply, error and notes; with Deep
	// also in the full prompts and bodies.
	Text string
	Deep bool
	// Feature is a feature name, "" for all.
	Feature string
	// Problems keeps only requests that failed or whose reply wasn't used.
	Problems bool
	BeforeID int64 // 0: from the newest
	Limit    int
}

const logColumns = `l.id, l.time, l.feature, l.ask, l.status, l.problem, coalesce(l.provider, ''), coalesce(l.model, ''), l.cached, l.background,
	l.user_id, coalesce(u.display_name, ''), l.household_id, coalesce(l.request_id, ''), l.latency_ms, l.tokens_in, l.tokens_out,
	coalesce(l.error, ''), coalesce(l.reply, ''), l.notes, l.names, l.attempts`

func logFields(e *LogEntry) []any {
	return []any{
		&e.ID, &e.Time, &e.Feature, &e.Ask, &e.Status, &e.Problem, &e.Provider, &e.Model, &e.Cached, &e.Background,
		&e.UserID, &e.UserName, &e.HouseholdID, &e.RequestID, &e.LatencyMs, &e.TokensIn, &e.TokensOut,
		&e.Error, &e.Reply, &e.Notes, &e.Names, &e.Attempts,
	}
}

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// Log lists logged requests, newest first, without Request and Raw. more
// says whether older ones match.
func (r *Router) Log(ctx context.Context, q LogQuery) (entries []LogEntry, more bool, err error) {
	limit := min(max(q.Limit, 1), 100)
	var pattern *string
	if t := strings.TrimSpace(q.Text); t != "" {
		p := "%" + likeEscaper.Replace(t) + "%"
		pattern = &p
	}
	rows, err := r.pool.Query(ctx, `SELECT `+logColumns+` FROM llm_log l LEFT JOIN app_user u ON u.id = l.user_id
		WHERE ($1::bigint = 0 OR l.id < $1) AND ($2 = '' OR l.feature = $2) AND (NOT $3 OR l.problem)
		  AND ($4::text IS NULL OR l.ask ILIKE $4 OR l.reply ILIKE $4 OR l.error ILIKE $4 OR l.notes::text ILIKE $4
		    OR ($5 AND (l.request::text ILIKE $4 OR l.raw::text ILIKE $4)))
		ORDER BY l.id DESC LIMIT $6`, q.BeforeID, q.Feature, q.Problems, pattern, q.Deep, limit+1)
	if err != nil {
		return nil, false, fmt.Errorf("llm: read log: %w", err)
	}
	entries, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (LogEntry, error) {
		var e LogEntry
		return e, row.Scan(logFields(&e)...)
	})
	if err != nil {
		return nil, false, fmt.Errorf("llm: read log: %w", err)
	}
	if len(entries) > limit {
		return entries[:limit], true, nil
	}
	return entries, false, nil
}

// LogEntry returns one logged request in full, or ErrLogNotFound.
func (r *Router) LogEntry(ctx context.Context, id int64) (LogEntry, error) {
	var e LogEntry
	err := r.pool.QueryRow(ctx, `SELECT `+logColumns+`, l.request, l.raw FROM llm_log l LEFT JOIN app_user u ON u.id = l.user_id
		WHERE l.id = $1`, id).Scan(append(logFields(&e), &e.Request, &e.Raw)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return e, ErrLogNotFound
	}
	return e, err
}
