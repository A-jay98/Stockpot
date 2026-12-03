package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/capture/receipt"
)

// ReceiptAdmin is the part of receipt.Service Admin → Capture uses.
type ReceiptAdmin interface {
	AdminStatus(ctx context.Context) (receipt.AdminStatus, error)
	AdminRetry(ctx context.Context, id uuid.UUID) error
	AdminLog(ctx context.Context, id uuid.UUID) ([]receipt.LogEntry, error)
}

var _ ReceiptAdmin = (*receipt.Service)(nil)

func noReceipts(ctx context.Context) Problem {
	return problemCtx(ctx, http.StatusServiceUnavailable, CodeNotFound, "Receipt reading is not available in this build.")
}

// GetAdminCapture implements StrictServerInterface.
func (s *Server) GetAdminCapture(ctx context.Context, _ GetAdminCaptureRequestObject) (GetAdminCaptureResponseObject, error) {
	if s.receipts == nil {
		p := noReceipts(ctx)
		return GetAdminCapturedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	st, err := s.receipts.AdminStatus(ctx)
	if err != nil {
		return nil, err
	}
	langs := st.OCR.Langs
	if langs == nil {
		langs = []string{}
	}
	return GetAdminCapture200JSONResponse{
		Receipts: st.Receipts, Llm: st.LLM, Mode: AdminCaptureMode(st.Mode), Vision: st.Vision,
		Last24h: st.Last24h, Last14d: st.Last14d, Kinds: st.Kinds,
		Failures: adminCaptures(st.Failures), Recent: adminCaptures(st.Recent),
		Ocr: AdminOCR{
			Available: st.OCR.Available, Version: optStr(st.OCR.Version), Langs: langs, Error: optStr(st.OCR.Error),
		},
		Aliases: st.Aliases,
	}, nil
}

func adminCaptures(in []receipt.AdminCapture) []AdminCaptureItem {
	out := make([]AdminCaptureItem, 0, len(in))
	for _, c := range in {
		out = append(out, AdminCaptureItem{
			Id: c.ID, Household: c.Household, Kind: c.Kind, Status: c.Status, Code: c.Code, Detail: c.Detail,
			Attempts: c.Attempts, Photos: c.Photos, Lines: c.Lines, Matched: c.Matched, StoreText: c.StoreText, UpdatedAt: c.UpdatedAt,
		})
	}
	return out
}

// RetryAdminCapture implements StrictServerInterface.
func (s *Server) RetryAdminCapture(ctx context.Context, req RetryAdminCaptureRequestObject) (RetryAdminCaptureResponseObject, error) {
	if s.receipts == nil {
		p := noReceipts(ctx)
		return RetryAdminCapturedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if err := s.receipts.AdminRetry(ctx, req.CaptureId); err != nil {
		if errors.Is(err, receipt.ErrCaptureNotFound) {
			p := problemCtx(ctx, http.StatusNotFound, CodeNotFound, "Receipt not found.")
			return RetryAdminCapturedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
		}
		if errors.Is(err, receipt.ErrNoPhotos) {
			p := problemCtx(ctx, http.StatusConflict, CodeNotChanged, "This receipt's photos are no longer kept, so it can't be read again.")
			return RetryAdminCapturedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
		}
		return nil, err
	}
	return RetryAdminCapture202Response{}, nil
}

// GetAdminCaptureLog implements StrictServerInterface.
func (s *Server) GetAdminCaptureLog(ctx context.Context, req GetAdminCaptureLogRequestObject) (GetAdminCaptureLogResponseObject, error) {
	if s.receipts == nil {
		p := noReceipts(ctx)
		return GetAdminCaptureLogdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	entries, err := s.receipts.AdminLog(ctx, req.CaptureId)
	if err != nil {
		return nil, err
	}
	out := make(GetAdminCaptureLog200JSONResponse, 0, len(entries))
	for _, e := range entries {
		out = append(out, AdminRecipeImportLogEntry{
			At: e.At, Attempt: e.Attempt, Step: e.Step, Outcome: AdminRecipeImportLogEntryOutcome(e.Outcome), Detail: e.Detail,
			Provider: e.Provider, Model: e.Model, LatencyMs: e.LatencyMs, Cached: e.Cached, Request: e.Request, Response: e.Response,
		})
	}
	return out, nil
}
