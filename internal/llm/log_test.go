package llm_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/a-jay98/stockpot/internal/llm"
)

func logPage(t *testing.T, e *env, q llm.LogQuery) []llm.LogEntry {
	t.Helper()
	q.Limit = 10
	out, _, err := e.router.Log(t.Context(), q)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func logDetail(t *testing.T, e *env, id int64) llm.LogEntry {
	t.Helper()
	d, err := e.router.LogEntry(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestLogFailoverKeepsQuestionPromptAndBodies(t *testing.T) {
	a, b := newFake(t, status(http.StatusInternalServerError, `{"error":{"message":"boom key-a"}}`)), newFake(t, ok(`{"answer":"milk"}`, 5, 7))
	off := provider("off", a)
	off.Enabled = false
	e := setup(t, off, provider("a", a), provider("b", b))
	req := ask("full prompt \x00 with 100% boilerplate")
	req.Ask, req.Names = "Which ingredient?\nPigs in a blanket", map[string]string{"i1": "Pigs in a blanket"}
	resp, err := e.router.Complete(t.Context(), req)
	if err != nil {
		t.Fatal(err)
	}

	got := logPage(t, e, llm.LogQuery{Text: "pigs in", Feature: "test"})
	if len(got) != 1 {
		t.Fatalf("entries = %+v", got)
	}
	l := got[0]
	if l.Ask != req.Ask || l.Status != llm.LogOK || l.Problem || l.Reply != `{"answer":"milk"}` || l.Provider != "b" || l.TokensIn != 5 || l.Names["i1"] == "" {
		t.Fatalf("entry = %+v", l)
	}
	var steps []string
	for _, at := range l.Attempts {
		steps = append(steps, at.Provider+" "+at.Status)
	}
	if s := strings.Join(steps, ", "); s != "off skipped, a error, b ok" {
		t.Fatalf("attempts = %s", s)
	}
	d := logDetail(t, e, l.ID)
	if d.Request.Messages[0].Text != "full prompt  with 100% boilerplate" {
		t.Fatalf("prompt = %q", d.Request.Messages[0].Text)
	}
	if len(d.Raw) != 3 || !strings.Contains(d.Raw[1].Response, "boom [redacted]") || !strings.Contains(d.Raw[2].Request, `"model":"b-model"`) {
		t.Fatalf("bodies = %+v", d.Raw)
	}

	// The prompt is only searched on request; % is not a wildcard.
	if n := len(logPage(t, e, llm.LogQuery{Text: "100% boiler"})); n != 0 {
		t.Fatalf("shallow search found %d", n)
	}
	if n := len(logPage(t, e, llm.LogQuery{Text: "100% boiler", Deep: true})); n != 1 {
		t.Fatalf("deep search found %d", n)
	}
	if n := len(logPage(t, e, llm.LogQuery{Text: "1% boiler", Deep: true})); n != 0 {
		t.Fatalf("wildcard matched %d", n)
	}

	// A reply that could not be used makes it a problem, and is searchable.
	if n := len(logPage(t, e, llm.LogQuery{Problems: true})); n != 0 {
		t.Fatalf("%d problems", n)
	}
	resp.Log.Note(t.Context(), llm.LogNote{OK: true, Text: "Milk: matched"}, llm.LogNote{Text: "Pigs: no such parent"})
	p := logPage(t, e, llm.LogQuery{Problems: true, Text: "no such parent"})
	if len(p) != 1 || len(p[0].Notes) != 2 {
		t.Fatalf("problems = %+v", p)
	}
	if _, err := e.router.LogEntry(t.Context(), l.ID+1); !errors.Is(err, llm.ErrLogNotFound) {
		t.Fatalf("err = %v", err)
	}
}

func TestLogKeepsFailures(t *testing.T) {
	f := newFake(t, ok("not json at all", 1, 1))
	e := setup(t, provider("a", f))
	req := ask("question?")
	req.Schema = json.RawMessage(`{"type":"object"}`)
	if _, err := e.router.Complete(t.Context(), req); !errors.Is(err, llm.ErrBadOutput) {
		t.Fatalf("err = %v", err)
	}
	l := logPage(t, e, llm.LogQuery{Problems: true})[0]
	if l.Status != llm.LogBadOutput || l.Reply != "not json at all" || l.Ask != "question?" || l.Error == "" {
		t.Fatalf("bad output = %+v", l)
	}

	// Nobody could take it: llm_call has no row, the log does.
	req = ask("again?")
	req.Provider = "nobody"
	if _, err := e.router.Complete(t.Context(), req); !errors.Is(err, llm.ErrUnavailable) {
		t.Fatalf("err = %v", err)
	}
	if l = logPage(t, e, llm.LogQuery{})[0]; l.Status != llm.LogUnavailable || l.Ask != "again?" || !strings.Contains(l.Error, "unknown provider") {
		t.Fatalf("unavailable = %+v", l)
	}
}

func TestLogCachedReply(t *testing.T) {
	e := setup(t, provider("a", newFake(t, ok("hello", 1, 1))))
	req := ask("hi")
	req.Feature.CacheTTL = time.Hour
	for range 2 {
		if _, err := e.router.Complete(t.Context(), req); err != nil {
			t.Fatal(err)
		}
	}
	got := logPage(t, e, llm.LogQuery{})
	if len(got) != 2 || !got[0].Cached || got[0].Reply != "hello" || got[1].Cached {
		t.Fatalf("entries = %+v", got)
	}
}

func TestLogNeverStoresUnsanitizedReplies(t *testing.T) {
	const secret = "4111111111111111"
	req := ask("read")
	req.Schema = json.RawMessage(`{"type":"object","required":["card"]}`)
	req.Sanitize = func(json.RawMessage) json.RawMessage { return json.RawMessage(`{"card":""}`) }
	for _, reply := range []string{`{"card":"` + secret + `"}`, `{"cards":"` + secret + `"}`, "card " + secret} {
		e := setup(t, provider("a", newFake(t, ok(reply, 1, 1))))
		_, _ = e.router.Complete(t.Context(), req)
		b, _ := json.Marshal(logDetail(t, e, logPage(t, e, llm.LogQuery{})[0].ID))
		if strings.Contains(string(b), secret) {
			t.Fatalf("reply %q stored: %s", reply, b)
		}
	}
}

func TestLogTranscription(t *testing.T) {
	f := newFake(t, func(w http.ResponseWriter, _ map[string]any) {
		_, _ = w.Write([]byte(`{"text":"two litres of milk","language":"english","duration":2}`))
	})
	p := provider("a", f)
	p.TranscriptionModel = "whisper"
	e := setup(t, p)
	if _, err := e.router.Transcribe(t.Context(), llm.TranscribeRequest{
		Feature: llm.Feature{Name: "test"}, Ask: "Write it down", Audio: []byte("AUDIOBYTES"), Filename: "a.m4a", MIME: "audio/mp4",
	}); err != nil {
		t.Fatal(err)
	}
	d := logDetail(t, e, logPage(t, e, llm.LogQuery{})[0].ID)
	if d.Ask != "Write it down" || d.Reply != "two litres of milk" || strings.Contains(d.Raw[0].Request, "AUDIOBYTES") || !strings.Contains(d.Raw[0].Request, "10 bytes") {
		t.Fatalf("entry = %+v", d)
	}
}
