package importer

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/llm"
)

// Import log (recipe_import_log): every step of every attempt, with the
// prompts sent and the raw replies, so the admin can see why an import came
// out the way it did. Kept retention.recipe_fetch_days like the fetch log.

// Steps of the import log.
const (
	StepReel       = "reel"
	StepTranscribe = "transcribe"
	StepFrames     = "frames"
	StepParse      = "parse"
	StepTranslate  = "translate"
	StepResult     = "result"
)

// Outcomes of a logged step.
const (
	OutcomeOK      = "ok"
	OutcomeSkipped = "skipped"
	OutcomeError   = "error"
)

const maxLogText = 60000

// LogEntry is one row of recipe_import_log.
type LogEntry struct {
	At        time.Time
	Attempt   int
	Step      string
	Outcome   string
	Detail    string
	Provider  *string
	Model     *string
	LatencyMs *int
	Cached    bool
	Request   *string
	Response  *string
}

type traceKey struct{}

type traceInfo struct {
	importID uuid.UUID
	attempt  int
}

func withTrace(ctx context.Context, id uuid.UUID, attempt int) context.Context {
	return context.WithValue(ctx, traceKey{}, traceInfo{importID: id, attempt: attempt})
}

// trace records e for the import in ctx (no-op outside an import job).
// Failures only log: the import log never fails an import.
func (s *Service) trace(ctx context.Context, e LogEntry) {
	ti, ok := ctx.Value(traceKey{}).(traceInfo)
	if !ok {
		return
	}
	clip := func(p *string) *string {
		if p == nil {
			return nil
		}
		v := truncate(*p, maxLogText)
		return &v
	}
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if _, err := s.d.Pool.Exec(wctx, `INSERT INTO recipe_import_log (import_id, attempt, step, outcome, detail, provider, model, latency_ms, cached, request, response)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
		ti.importID, ti.attempt, e.Step, e.Outcome, truncate(e.Detail, 2000), e.Provider, e.Model, e.LatencyMs, e.Cached,
		clip(e.Request), clip(e.Response)); err != nil {
		slog.WarnContext(ctx, "recipe import: log", "err", err)
	}
}

// complete runs an LLM request and logs it under step.
func (s *Service) complete(ctx context.Context, step string, req llm.Request) (llm.Response, error) {
	resp, err := s.d.LLM.Complete(ctx, req)
	e := LogEntry{Step: step, Outcome: OutcomeOK, Detail: req.Feature.Name, Request: ptr(promptText(req.Messages))}
	if err != nil {
		e.Outcome, e.Detail = OutcomeError, req.Feature.Name+": "+err.Error()
	} else {
		e.Provider, e.Model, e.Cached = nilIfEmpty(resp.Provider), nilIfEmpty(resp.Model), resp.Cached
		ms := int(resp.Latency.Milliseconds())
		e.LatencyMs = &ms
		out := resp.Text
		if len(resp.JSON) > 0 {
			out = prettyJSON(resp.JSON)
		}
		e.Response = &out
	}
	s.trace(ctx, e)
	return resp, err
}

func promptText(msgs []llm.Message) string {
	var b strings.Builder
	for _, m := range msgs {
		fmt.Fprintf(&b, "[%s]\n%s\n", m.Role, m.Text)
		if len(m.Images) > 0 {
			fmt.Fprintf(&b, "[+%d images]\n", len(m.Images))
		}
		b.WriteString("\n")
	}
	return strings.TrimSpace(b.String())
}

func prettyJSON(raw json.RawMessage) string {
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return string(raw)
	}
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return string(raw)
	}
	return string(b)
}

func ptr[T any](v T) *T { return &v }

// AdminLog is an import's log, oldest first.
func (s *Service) AdminLog(ctx context.Context, id uuid.UUID) ([]LogEntry, error) {
	rows, err := s.d.Pool.Query(ctx, `SELECT created_at, attempt, step, outcome, coalesce(detail, ''), provider, model, latency_ms, cached, request, response
		FROM recipe_import_log WHERE import_id = $1 ORDER BY id LIMIT 500`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []LogEntry{}
	for rows.Next() {
		var e LogEntry
		if err := rows.Scan(&e.At, &e.Attempt, &e.Step, &e.Outcome, &e.Detail, &e.Provider, &e.Model, &e.LatencyMs, &e.Cached, &e.Request, &e.Response); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}
