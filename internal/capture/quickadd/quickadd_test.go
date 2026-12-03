package quickadd_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/capture/quickadd"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

// fakeLLM answers with the first candidate of every item (or err), recording requests.
type fakeLLM struct {
	err        error
	reqs       []llm.Request
	audio      []llm.TranscribeRequest
	transcript string
	canHear    bool
	reply      func(items []promptItem) string
}

type promptItem struct {
	Ref        string   `json:"ref"`
	Text       string   `json:"text"`
	Candidates []string `json:"candidates"`
}

func (f *fakeLLM) Complete(_ context.Context, req llm.Request) (llm.Response, error) {
	f.reqs = append(f.reqs, req)
	if f.err != nil {
		return llm.Response{}, f.err
	}
	var p struct {
		Items []promptItem `json:"items"`
	}
	if err := json.Unmarshal([]byte(req.Messages[1].Text), &p); err != nil {
		return llm.Response{}, err
	}
	return llm.Response{JSON: json.RawMessage(f.reply(p.Items)), Provider: "fake"}, nil
}

func (f *fakeLLM) Transcribe(_ context.Context, req llm.TranscribeRequest) (llm.Transcription, error) {
	f.audio = append(f.audio, req)
	if f.err != nil {
		return llm.Transcription{}, f.err
	}
	return llm.Transcription{Text: f.transcript}, nil
}

func (f *fakeLLM) TranscriptionAvailable(context.Context) bool { return f.canHear }

func newService(t *testing.T, fake *fakeLLM) (*quickadd.Service, *pgxpool.Pool, uuid.UUID) {
	t.Helper()
	pool := testdb.New(t)
	if err := catalog.Seed(t.Context(), pool); err != nil {
		t.Fatal(err)
	}
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Load(t.Context()); err != nil {
		t.Fatal(err)
	}
	var hh uuid.UUID
	if err := pool.QueryRow(t.Context(), `INSERT INTO household (id, name) VALUES (gen_random_uuid(), 'Home') RETURNING id`).Scan(&hh); err != nil {
		t.Fatal(err)
	}
	return &quickadd.Service{Pool: pool, Settings: store, LLM: fake}, pool, hh
}

func TestParseText(t *testing.T) {
	fake := &fakeLLM{reply: func(items []promptItem) string {
		var out []map[string]any
		for _, it := range items {
			slug := ""
			if len(it.Candidates) > 0 {
				slug, _, _ = strings.Cut(it.Candidates[0], " ")
			}
			out = append(out, map[string]any{
				"ref": it.Ref, "name": "Zorbo snax", "ingredient_slug": slug, "category_slug": "no-such-category",
				"location_kind": "pantry", "qty": 2, "unit": "box", "not_food": strings.Contains(it.Text, "bag fee"),
			})
		}
		b, _ := json.Marshal(map[string]any{"items": out})
		return string(b)
	}}
	s, pool, hh := newService(t, fake)
	ctx := t.Context()

	got, err := s.ParseText(ctx, hh, []string{"cilantro", "zorbo snax", "bag fee", " "})
	if err != nil {
		t.Fatal(err)
	}
	// cilantro: the resolver; zorbo crackers: the LLM; the bag fee isn't food; blank is skipped.
	if len(got) != 2 || got[0].Index != 0 || got[0].Source != "rule" || got[0].IngredientID == nil ||
		got[1].Index != 1 || got[1].Source != "llm" {
		t.Fatalf("guesses %+v", got)
	}
	g := got[1]
	if g.Name != "Zorbo snax" || g.LocationKind == nil || *g.LocationKind != "pantry" ||
		g.Qty == nil || *g.Qty != "2" || *g.Unit != "box" || g.CategoryID != nil {
		t.Fatalf("llm guess %+v", g)
	}
	if g.IngredientID != nil {
		var global bool
		if err := pool.QueryRow(ctx, `SELECT household_id IS NULL FROM ingredient WHERE id = $1`, *g.IngredientID).Scan(&global); err != nil || !global {
			t.Fatalf("ingredient %v global=%v err=%v", *g.IngredientID, global, err)
		}
	}
	if len(fake.reqs) != 1 || fake.reqs[0].Feature != quickadd.FeatureText || fake.reqs[0].Schema == nil {
		t.Fatalf("requests %+v", fake.reqs)
	}
	// Only unmatched lines and the registry went out.
	sent := fake.reqs[0].Messages[1].Text
	if strings.Contains(sent, "cilantro") || !strings.Contains(sent, "zorbo") || !strings.Contains(sent, "allowed_category_slugs") {
		t.Fatalf("prompt %s", sent)
	}

	// LLM unavailable: rule matches still come back; with none, the error does.
	fake.err = llm.ErrUnavailable
	got, err = s.ParseText(ctx, hh, []string{"cilantro", "zorbo snax"})
	if err != nil || len(got) != 1 || got[0].Source != "rule" {
		t.Fatalf("partial %+v %v", got, err)
	}
	if _, err := s.ParseText(ctx, hh, []string{"zorbo snax"}); !errors.Is(err, llm.ErrUnavailable) {
		t.Fatalf("unavailable: %v", err)
	}
	if _, err := s.ParseText(ctx, hh, make([]string, quickadd.MaxLines+1)); !errors.Is(err, quickadd.ErrTooMany) {
		t.Fatalf("too many: %v", err)
	}
}

func TestTranscribe(t *testing.T) {
	fake := &fakeLLM{transcript: " 2 litres of milk and eggs ", canHear: true}
	s, _, _ := newService(t, fake)
	ctx := t.Context()
	if !s.VoiceAvailable(ctx) {
		t.Fatal("voice should be available")
	}
	text, err := s.Transcribe(ctx, "audio/webm;codecs=opus", []byte("opus"))
	if err != nil || text != "2 litres of milk and eggs" {
		t.Fatalf("text %q err %v", text, err)
	}
	a := fake.audio[0]
	if a.Feature != quickadd.FeatureTranscribe || a.MIME != "audio/webm" || a.Filename != "dictation.webm" || a.Language != "en" {
		t.Fatalf("request %+v", a)
	}
	if _, err := s.Transcribe(ctx, "audio/mp4", []byte("aac")); err != nil || fake.audio[1].Filename != "dictation.m4a" {
		t.Fatalf("mp4: %v %+v", err, fake.audio[1])
	}
	for _, c := range []struct {
		ct    string
		audio []byte
		want  error
	}{
		{"audio/wav", []byte("x"), quickadd.ErrBadAudio},
		{"audio/ogg", nil, quickadd.ErrEmptyAudio},
		{"audio/ogg", make([]byte, quickadd.MaxAudioBytes+1), quickadd.ErrAudioSize},
	} {
		if _, err := s.Transcribe(ctx, c.ct, c.audio); !errors.Is(err, c.want) {
			t.Fatalf("%s: %v, want %v", c.ct, err, c.want)
		}
	}
	if err := s.Settings.Set(ctx, quickadd.FlagVoice.Key(), json.RawMessage(`false`), nil); err != nil {
		t.Fatal(err)
	}
	if s.VoiceAvailable(ctx) {
		t.Fatal("voice with the flag off")
	}
	if _, err := s.Transcribe(ctx, "audio/webm", []byte("x")); !errors.Is(err, quickadd.ErrVoiceOff) {
		t.Fatalf("flag off: %v", err)
	}
}
