package httpapi

import (
	"context"
	"errors"
	"io"
	"net/http"

	"github.com/getkin/kin-openapi/openapi3filter"
	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/capture/quickadd"
	"github.com/a-jay98/stockpot/internal/identity"
)

// QuickAdd serves /v1/capture/{options,parse-text,transcribe}.
type QuickAdd interface {
	ParseText(ctx context.Context, hh uuid.UUID, lines []string) ([]quickadd.Guess, error)
	Transcribe(ctx context.Context, contentType string, audio []byte) (string, error)
	VoiceAvailable(ctx context.Context) bool
}

var _ QuickAdd = (*quickadd.Service)(nil)

func init() {
	// Recordings are raw bytes; the provider decodes them.
	for _, ct := range quickadd.AudioTypes {
		openapi3filter.RegisterBodyDecoder(ct, openapi3filter.FileBodyDecoder)
	}
}

// GetCaptureOptions implements StrictServerInterface.
func (s *Server) GetCaptureOptions(ctx context.Context, _ GetCaptureOptionsRequestObject) (GetCaptureOptionsResponseObject, error) {
	voice := s.quickAdd != nil && s.quickAdd.VoiceAvailable(ctx)
	return GetCaptureOptions200JSONResponse(CaptureOptions{Voice: voice}), nil
}

// ParseCaptureText implements StrictServerInterface.
func (s *Server) ParseCaptureText(ctx context.Context, req ParseCaptureTextRequestObject) (ParseCaptureTextResponseObject, error) {
	if s.quickAdd == nil {
		p := noLLM(ctx)
		return ParseCaptureTextdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if req.Body == nil {
		p := problemCtx(ctx, http.StatusUnprocessableEntity, CodeInvalidValue, "lines are required.")
		return ParseCaptureTextdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	guesses, err := s.quickAdd.ParseText(ctx, hh, req.Body.Lines)
	if p, ok := LLMProblem(ctx, err); ok {
		return ParseCaptureTextdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if errors.Is(err, quickadd.ErrTooMany) {
		p := problemCtx(ctx, http.StatusUnprocessableEntity, CodeInvalidValue, "At most 30 lines at a time.")
		return ParseCaptureTextdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if err != nil {
		return nil, err
	}
	out := CaptureTextResult{Items: make([]CaptureTextGuess, 0, len(guesses))}
	for _, g := range guesses {
		item := CaptureTextGuess{
			Index: g.Index, Name: g.Name, IngredientId: g.IngredientID, CategoryId: g.CategoryID,
			Qty: g.Qty, Unit: g.Unit, Source: CaptureTextGuessSource(g.Source), Confidence: float32(g.Confidence),
		}
		if g.LocationKind != nil {
			k := CaptureTextGuessLocationKind(*g.LocationKind)
			item.LocationKind = &k
		}
		out.Items = append(out.Items, item)
	}
	return ParseCaptureText200JSONResponse(out), nil
}

// TranscribeCapture implements StrictServerInterface.
func (s *Server) TranscribeCapture(ctx context.Context, req TranscribeCaptureRequestObject) (TranscribeCaptureResponseObject, error) {
	fail := func(p Problem) (TranscribeCaptureResponseObject, error) {
		return TranscribeCapturedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if s.quickAdd == nil {
		return fail(noLLM(ctx))
	}
	audio, err := io.ReadAll(io.LimitReader(req.Body, quickadd.MaxAudioBytes+1))
	if err != nil {
		return nil, err
	}
	text, err := s.quickAdd.Transcribe(ctx, req.ContentType, audio)
	if p, ok := LLMProblem(ctx, err); ok {
		return fail(p)
	}
	switch {
	case errors.Is(err, quickadd.ErrVoiceOff):
		return fail(problemCtx(ctx, http.StatusServiceUnavailable, CodeLLMUnavailable, "Voice input is off; use the keyboard's dictation instead."))
	case errors.Is(err, quickadd.ErrBadAudio):
		return fail(problemCtx(ctx, http.StatusUnsupportedMediaType, CodeUnsupportedMedia, "Send webm, mp4 or ogg audio."))
	case errors.Is(err, quickadd.ErrAudioSize):
		return fail(problemCtx(ctx, http.StatusRequestEntityTooLarge, CodeTooLarge, "Recordings may be at most 2 MB (about a minute)."))
	case errors.Is(err, quickadd.ErrEmptyAudio):
		return fail(problemCtx(ctx, http.StatusUnprocessableEntity, CodeInvalidValue, "The recording is empty."))
	case err != nil:
		return nil, err
	}
	return TranscribeCapture200JSONResponse(CaptureTranscript{Text: text}), nil
}
