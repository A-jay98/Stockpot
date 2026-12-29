package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/a-jay98/stockpot/internal/llm"
)

// ListLLMLog lists what features asked the LLM and what came back.
func (s *Server) ListLLMLog(ctx context.Context, req ListLLMLogRequestObject) (ListLLMLogResponseObject, error) {
	if s.llm == nil {
		p := noLLM(ctx)
		return ListLLMLogdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	p := req.Params
	q := llm.LogQuery{
		Text: deref(p.Q), Deep: deref(p.Deep), Feature: deref(p.Feature), Problems: deref(p.Problems),
		BeforeID: deref(p.Before), Limit: 30,
	}
	if p.Limit != nil {
		q.Limit = *p.Limit
	}
	entries, more, err := s.llm.Log(ctx, q)
	if err != nil {
		return nil, err
	}
	out := LLMLogPage{Items: make([]LLMLogEntry, 0, len(entries))}
	for i := range entries {
		out.Items = append(out.Items, llmLogOut(&entries[i]))
	}
	if more {
		out.NextBefore = &entries[len(entries)-1].ID
	}
	return ListLLMLog200JSONResponse(out), nil
}

// GetLLMLogEntry returns one logged request with its prompt and raw bodies.
func (s *Server) GetLLMLogEntry(ctx context.Context, req GetLLMLogEntryRequestObject) (GetLLMLogEntryResponseObject, error) {
	if s.llm == nil {
		p := noLLM(ctx)
		return GetLLMLogEntrydefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	e, err := s.llm.LogEntry(ctx, req.Id)
	if errors.Is(err, llm.ErrLogNotFound) {
		p := problemCtx(ctx, http.StatusNotFound, CodeNotFound, "Not in the log any more.")
		return GetLLMLogEntrydefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if err != nil {
		return nil, err
	}
	out := LLMLogDetail{Entry: llmLogOut(&e), Messages: []LLMLogMessage{}, Bodies: make([]LLMLogBodies, 0, len(e.Raw))}
	if r := e.Request; r != nil {
		for _, m := range r.Messages {
			out.Messages = append(out.Messages, LLMLogMessage{Role: string(m.Role), Text: m.Text, Images: len(m.Images)})
		}
		out.Schema, out.SchemaName = rawOrNil(r.Schema), optional(r.SchemaName)
		out.Temperature, out.PinnedProvider = r.Temperature, optional(r.Provider)
		if r.MaxTokens > 0 {
			out.MaxTokens = &r.MaxTokens
		}
	}
	for _, b := range e.Raw {
		out.Bodies = append(out.Bodies, LLMLogBodies{Request: optional(b.Request), Response: optional(b.Response)})
	}
	return GetLLMLogEntry200JSONResponse(out), nil
}

func llmLogOut(e *llm.LogEntry) LLMLogEntry {
	out := LLMLogEntry{
		Id: e.ID, Time: e.Time.UTC(), Feature: e.Feature, Ask: e.Ask, Status: LLMLogEntryStatus(e.Status), Problem: e.Problem,
		Provider: optional(e.Provider), Model: optional(e.Model), Cached: e.Cached, Background: e.Background,
		UserId: e.UserID, UserName: optional(e.UserName), HouseholdId: e.HouseholdID, RequestId: optional(e.RequestID),
		LatencyMs: e.LatencyMs, TokensIn: e.TokensIn, TokensOut: e.TokensOut,
		Error: optional(e.Error), Reply: optional(e.Reply), Names: e.Names,
		Notes: make([]LLMLogNote, 0, len(e.Notes)), Attempts: make([]LLMLogAttempt, 0, len(e.Attempts)),
	}
	for _, n := range e.Notes {
		out.Notes = append(out.Notes, LLMLogNote{Ok: n.OK, Text: n.Text})
	}
	for _, a := range e.Attempts {
		out.Attempts = append(out.Attempts, LLMLogAttempt{
			Provider: a.Provider, Model: optional(a.Model), Status: LLMLogAttemptStatus(a.Status), Error: optional(a.Error),
			LatencyMs: a.LatencyMs, TokensIn: a.TokensIn, TokensOut: a.TokensOut,
		})
	}
	return out
}
