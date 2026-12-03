package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/capture/quickadd"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/llm"
)

type fakeQuickAdd struct {
	hh    uuid.UUID
	lines []string
	ct    string
	audio []byte
	err   error
}

func (f *fakeQuickAdd) ParseText(_ context.Context, hh uuid.UUID, lines []string) ([]quickadd.Guess, error) {
	f.hh, f.lines = hh, lines
	if f.err != nil {
		return nil, f.err
	}
	ing, kind, q, u := uuid.New(), "pantry", "2", "box"
	return []quickadd.Guess{{Index: 1, Name: "Zorbo snax", IngredientID: &ing, LocationKind: &kind, Qty: &q, Unit: &u, Source: "llm", Confidence: 0.7}}, nil
}

func (f *fakeQuickAdd) Transcribe(_ context.Context, ct string, audio []byte) (string, error) {
	f.ct, f.audio = ct, audio
	if f.err != nil {
		return "", f.err
	}
	return "milk and eggs", nil
}

func (f *fakeQuickAdd) VoiceAvailable(context.Context) bool { return f.err == nil }

func TestQuickAddEndpoints(t *testing.T) {
	p := &identity.Principal{UserID: uuid.New(), Status: identity.StatusActive, HouseholdID: uuid.New()}
	f := &fakeQuickAdd{}
	h := newHandler(t, NewServer(Deps{QuickAdd: f}), Options{PublicURL: testOrigin, Authorizer: allowAll{}, Session: func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(identity.WithPrincipal(r.Context(), p)))
		})
	}})

	rec := do(h, llmRequest(t, http.MethodGet, "/api/v1/capture/options", ""))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"voice":true`) {
		t.Fatalf("options: %d %s", rec.Code, rec.Body)
	}

	rec = do(h, llmRequest(t, http.MethodPost, "/api/v1/capture/parse-text", `{"lines":["cilantro","zorbo snax"]}`))
	var out CaptureTextResult
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &out) != nil {
		t.Fatalf("parse: %d %s", rec.Code, rec.Body)
	}
	if f.hh != p.HouseholdID || len(f.lines) != 2 || len(out.Items) != 1 || out.Items[0].Index != 1 ||
		*out.Items[0].LocationKind != "pantry" || out.Items[0].Source != "llm" {
		t.Fatalf("%+v", out)
	}
	if rec := do(h, llmRequest(t, http.MethodPost, "/api/v1/capture/parse-text", `{"lines":[]}`)); rec.Code != http.StatusBadRequest {
		t.Fatalf("no lines: %d", rec.Code)
	}

	audio := func(ct, body string) *http.Request {
		r := llmRequest(t, http.MethodPost, "/api/v1/capture/transcribe", body)
		r.Header.Set("Content-Type", ct)
		return r
	}
	rec = do(h, audio("audio/webm", "opus-bytes"))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "milk and eggs") || f.ct != "audio/webm" || string(f.audio) != "opus-bytes" {
		t.Fatalf("transcribe: %d %s %q", rec.Code, rec.Body, f.ct)
	}
	if rec := do(h, audio("audio/webm", strings.Repeat("x", quickadd.MaxAudioBytes+10))); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("too large: %d", rec.Code)
	}

	f.err = llm.ErrUnavailable
	if rec := do(h, llmRequest(t, http.MethodPost, "/api/v1/capture/parse-text", `{"lines":["x"]}`)); rec.Code != http.StatusServiceUnavailable ||
		!strings.Contains(rec.Body.String(), CodeLLMUnavailable) {
		t.Fatalf("parse unavailable: %d %s", rec.Code, rec.Body)
	}
	f.err = quickadd.ErrVoiceOff
	if rec := do(h, audio("audio/ogg", "x")); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("voice off: %d", rec.Code)
	}
	f.err = quickadd.ErrBadAudio
	if rec := do(h, audio("audio/ogg", "x")); rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("bad audio: %d", rec.Code)
	}
}
