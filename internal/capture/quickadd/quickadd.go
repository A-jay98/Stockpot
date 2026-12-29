// Package quickadd is the server half of typed and dictated quick add
// (architecture-m3 §7). The web client parses the text itself (offline, no
// LLM) and matches it against the household's products and ingredients;
// only lines it could not match come here. ParseText runs the deterministic
// resolver first and asks the LLM (feature capture_text) only for what is
// left. Transcribe turns a short recording into text (capture_transcribe);
// the audio is never stored.
package quickadd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/units"
)

// FlagVoice gates "Hold to dictate" on the Type tab.
var FlagVoice = settings.Define(settings.Def[bool]{
	Key:         "flag.voice_input",
	Default:     true,
	Description: "Quick add: hold the mic to dictate a list (sent to the transcription model, never stored). Off: the mic button is hidden.",
})

// LLM features. Typed lines repeat (the same staples every week), so their
// answers are cached; recordings never repeat byte for byte, so they aren't.
var (
	FeatureText       = llm.Feature{Name: "capture_text", CacheTTL: 7 * 24 * time.Hour}
	FeatureTranscribe = llm.Feature{Name: "capture_transcribe"}
)

// Limits of one request.
const (
	MaxLines      = 30
	MaxLineLen    = 200
	MaxAudioBytes = 2 << 20
	candidatesPer = 8
)

// AudioTypes are the recordings Transcribe takes: what MediaRecorder makes
// (webm/opus in Chrome and Firefox, mp4/aac in Safari, ogg/opus in older
// Firefox).
var AudioTypes = []string{"audio/webm", "audio/mp4", "audio/ogg"}

// Errors callers map to problems.
var (
	ErrTooMany    = errors.New("too many lines")
	ErrBadAudio   = errors.New("unsupported audio")
	ErrAudioSize  = errors.New("audio too large")
	ErrVoiceOff   = errors.New("voice input is off")
	ErrEmptyAudio = errors.New("no audio")
)

// Gateway is the part of llm.Router quick add uses.
type Gateway interface {
	Complete(ctx context.Context, req llm.Request) (llm.Response, error)
	Transcribe(ctx context.Context, req llm.TranscribeRequest) (llm.Transcription, error)
	TranscriptionAvailable(ctx context.Context) bool
}

var _ Gateway = (*llm.Router)(nil)

// Service answers the quick add endpoints.
type Service struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	// LLM is nil when the gateway isn't configured: lines then come back
	// with rule matches only.
	LLM Gateway
}

// Guess is what the server made of one line. Index is the line's position
// in the request. Lines it could not place are left out.
type Guess struct {
	Index        int
	Name         string
	IngredientID *uuid.UUID
	CategoryID   *uuid.UUID
	LocationKind *string
	Qty, Unit    *string
	// Source is "rule" (the resolver) or "llm".
	Source     string
	Confidence float64
}

// ParseText places typed lines the client could not match. The resolver
// goes first; the rest go to the LLM in one call. An LLM failure is only
// returned when nothing could be placed, so the client keeps what rules
// found.
func (s *Service) ParseText(ctx context.Context, hh uuid.UUID, lines []string) ([]Guess, error) {
	if len(lines) > MaxLines {
		return nil, ErrTooMany
	}
	out := []Guess{}
	var rest []int
	for i, raw := range lines {
		name := clip(raw)
		if name == "" {
			continue
		}
		m, err := resolve.Resolver{}.Resolve(ctx, s.Pool, hh, name, nil)
		if err != nil {
			return nil, err
		}
		if m == nil || m.Confidence < resolve.AutoAccept {
			rest = append(rest, i)
			continue
		}
		g := Guess{Index: i, Name: capitalize(name), IngredientID: &m.IngredientID, Source: "rule", Confidence: float64(m.Confidence)}
		if m.LocationHint != "" {
			g.LocationKind = &m.LocationHint
		}
		if id, err := s.categoryID(ctx, m.CategorySlug); err != nil {
			return nil, err
		} else if id != nil {
			g.CategoryID = id
		}
		out = append(out, g)
	}
	if len(rest) == 0 {
		return out, nil
	}
	if s.LLM == nil {
		if len(out) == 0 {
			return nil, fmt.Errorf("%w: gateway not configured", llm.ErrUnavailable)
		}
		return out, nil
	}
	guessed, err := s.ask(ctx, hh, lines, rest)
	if err != nil {
		if len(out) > 0 && (errors.Is(err, llm.ErrUnavailable) || errors.Is(err, llm.ErrBadOutput)) {
			return out, nil
		}
		return nil, err
	}
	out = append(out, guessed...)
	slices.SortFunc(out, func(a, b Guess) int { return a.Index - b.Index })
	return out, nil
}

const textSystem = `You read a household's quick list of groceries they just bought or have, one item per entry, and say what each item is.
For each item (by "ref"):
- name: a short product name in the user's language and words, capitalised, without amounts, dates or places ("Frozen dumplings", "Greek yogurt", "Paper towels"). Fix obvious typos.
- ingredient_slug: the ingredient it is, chosen ONLY from that item's "candidates"; empty when none fits.
- category_slug: from allowed_category_slugs; empty when unsure.
- location_kind: where it is usually kept once home: fridge, freezer or pantry; empty when unsure.
- qty and unit: an amount the text states and the item didn't already have, with unit from allowed_units; qty 0 and unit empty otherwise. Never invent an amount.
- not_food: true only for things that are clearly not food or drink (a bag fee, batteries); household supplies like paper towels are not food either.
Reply with JSON only.`

// textSchema restricts slugs per request (enum), so a reply can only name
// ingredients and categories from the registry.
func textSchema(slugs, cats []string) json.RawMessage {
	enum := func(vals []string) []string { return append([]string{""}, vals...) }
	schema := map[string]any{
		"type": "object", "additionalProperties": false, "required": []string{"items"},
		"properties": map[string]any{
			"items": map[string]any{
				"type": "array", "maxItems": MaxLines,
				"items": map[string]any{
					"type": "object", "additionalProperties": false,
					"required": []string{"ref", "name", "ingredient_slug", "category_slug", "location_kind", "qty", "unit", "not_food"},
					"properties": map[string]any{
						"ref":             map[string]any{"type": "string"},
						"name":            map[string]any{"type": "string"},
						"ingredient_slug": map[string]any{"type": "string", "enum": enum(slugs)},
						"category_slug":   map[string]any{"type": "string", "enum": enum(cats)},
						"location_kind":   map[string]any{"type": "string", "enum": []string{"", "fridge", "freezer", "pantry"}},
						"qty":             map[string]any{"type": "number"},
						"unit":            map[string]any{"type": "string", "enum": enum(units.Codes())},
						"not_food":        map[string]any{"type": "boolean"},
					},
				},
			},
		},
	}
	b, _ := json.Marshal(schema) // plain data
	return b
}

type answer struct {
	Ref            string  `json:"ref"`
	Name           string  `json:"name"`
	IngredientSlug string  `json:"ingredient_slug"`
	CategorySlug   string  `json:"category_slug"`
	LocationKind   string  `json:"location_kind"`
	Qty            float64 `json:"qty"`
	Unit           string  `json:"unit"`
	NotFood        bool    `json:"not_food"`
}

// ask sends lines[idx] to the LLM. Only the item text and global
// ingredient candidates go out: no household data.
func (s *Service) ask(ctx context.Context, hh uuid.UUID, lines []string, idx []int) ([]Guess, error) {
	cats, err := s.categorySlugs(ctx)
	if err != nil {
		return nil, err
	}
	type item struct {
		Ref        string   `json:"ref"`
		Text       string   `json:"text"`
		Candidates []string `json:"candidates"`
	}
	prompt := struct {
		Items      []item   `json:"items"`
		Categories []string `json:"allowed_category_slugs"`
		Units      []string `json:"allowed_units"`
	}{Categories: cats, Units: units.Codes()}
	allowed := map[string][]string{} // ref → candidate slugs
	var slugs []string
	for _, i := range idx {
		ref := "l" + strconv.Itoa(i+1)
		text := clip(lines[i])
		cands, err := resolve.Candidates(ctx, s.Pool, hh, text, nil, candidatesPer)
		if err != nil {
			return nil, err
		}
		it := item{Ref: ref, Text: text, Candidates: make([]string, 0, len(cands))}
		for _, c := range cands {
			it.Candidates = append(it.Candidates, c.Slug+" ("+c.Name+")")
			allowed[ref] = append(allowed[ref], c.Slug)
			slugs = append(slugs, c.Slug)
		}
		prompt.Items = append(prompt.Items, it)
	}
	slices.Sort(slugs)
	slugs = slices.Compact(slugs)
	body, _ := json.Marshal(prompt) // plain data
	names := map[string]string{}    // by ref, for the LLM log
	question := make([]string, 0, len(prompt.Items))
	for _, it := range prompt.Items {
		names[it.Ref] = it.Text
		question = append(question, it.Text)
	}
	resp, err := s.LLM.Complete(ctx, llm.Request{
		Ask:     "What are these typed items?\n" + strings.Join(question, "\n"),
		Names:   names,
		Feature: FeatureText, Schema: textSchema(slugs, cats), SchemaName: "capture_text", MaxTokens: 200 + 80*len(idx),
		Messages: []llm.Message{{Role: llm.RoleSystem, Text: textSystem}, {Role: llm.RoleUser, Text: string(body)}},
	})
	if err != nil {
		return nil, err
	}
	var reply struct {
		Items []answer `json:"items"`
	}
	if err := json.Unmarshal(resp.JSON, &reply); err != nil {
		return nil, fmt.Errorf("%w: %w", llm.ErrBadOutput, err)
	}
	byRef := map[string]answer{}
	for _, a := range reply.Items {
		byRef[a.Ref] = a
	}
	var out []Guess
	for _, i := range idx {
		ref := "l" + strconv.Itoa(i+1)
		a, ok := byRef[ref]
		if !ok || a.NotFood {
			resp.Log.Note(ctx, llm.LogNote{Text: names[ref] + ": left for the person to name (not food, or not answered)"})
			continue
		}
		g, err := s.guess(ctx, i, a, allowed[ref], cats)
		if err != nil {
			return nil, err
		}
		if g == nil {
			resp.Log.Note(ctx, llm.LogNote{Text: names[ref] + ": left for the person to name, nothing usable in the answer"})
			continue
		}
		out = append(out, *g)
	}
	return out, nil
}

// guess validates one answer against the closed lists; anything outside
// them is dropped rather than trusted.
func (s *Service) guess(ctx context.Context, i int, a answer, slugs, cats []string) (*Guess, error) {
	g := Guess{Index: i, Name: clip(a.Name), Source: "llm", Confidence: 0.7}
	if a.IngredientSlug != "" && slices.Contains(slugs, a.IngredientSlug) {
		var id uuid.UUID
		err := s.Pool.QueryRow(ctx, `SELECT id FROM ingredient WHERE slug = $1 AND household_id IS NULL AND deleted_at IS NULL`, a.IngredientSlug).Scan(&id)
		if err == nil {
			g.IngredientID = &id
		} else if !isNoRows(err) {
			return nil, err
		}
	}
	if a.CategorySlug != "" && slices.Contains(cats, a.CategorySlug) {
		id, err := s.categoryID(ctx, a.CategorySlug)
		if err != nil {
			return nil, err
		}
		g.CategoryID = id
	}
	switch a.LocationKind {
	case "fridge", "freezer", "pantry":
		k := a.LocationKind
		g.LocationKind = &k
	}
	if units.Valid(a.Unit) && a.Qty > 0 && a.Qty <= 10000 {
		q := strconv.FormatFloat(math.Round(a.Qty*1000)/1000, 'f', -1, 64)
		if q != "0" {
			u := a.Unit
			g.Qty, g.Unit = &q, &u
		}
	}
	if g.Name == "" && g.IngredientID == nil {
		return nil, nil //nolint:nilnil // nothing usable: the line stays the user's
	}
	return &g, nil
}

func (s *Service) categorySlugs(ctx context.Context) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT slug FROM category WHERE household_id IS NULL AND deleted_at IS NULL ORDER BY sort, slug`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var slug string
		if err := rows.Scan(&slug); err != nil {
			return nil, err
		}
		out = append(out, slug)
	}
	return out, rows.Err()
}

func (s *Service) categoryID(ctx context.Context, slug string) (*uuid.UUID, error) {
	if slug == "" {
		return nil, nil //nolint:nilnil // no category
	}
	var id uuid.UUID
	err := s.Pool.QueryRow(ctx, `SELECT id FROM category WHERE slug = $1 AND household_id IS NULL AND deleted_at IS NULL`, slug).Scan(&id)
	if isNoRows(err) {
		return nil, nil //nolint:nilnil // unknown slug
	}
	if err != nil {
		return nil, err
	}
	return &id, nil
}

// VoiceAvailable reports whether "Hold to dictate" can work now: the flag
// is on and some provider can transcribe.
func (s *Service) VoiceAvailable(ctx context.Context) bool {
	return FlagVoice.Get(s.Settings) && s.LLM != nil && s.LLM.TranscriptionAvailable(ctx)
}

// Transcribe turns a recording into text. The audio only lives in memory
// for the call. Clients cap recordings at 60 s; the size cap bounds it here.
func (s *Service) Transcribe(ctx context.Context, contentType string, audio []byte) (string, error) {
	if !FlagVoice.Get(s.Settings) {
		return "", ErrVoiceOff
	}
	mime := strings.ToLower(strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0]))
	if !slices.Contains(AudioTypes, mime) {
		return "", ErrBadAudio
	}
	if len(audio) == 0 {
		return "", ErrEmptyAudio
	}
	if len(audio) > MaxAudioBytes {
		return "", ErrAudioSize
	}
	if s.LLM == nil {
		return "", fmt.Errorf("%w: gateway not configured", llm.ErrUnavailable)
	}
	ext := strings.TrimPrefix(mime, "audio/")
	if ext == "mp4" {
		ext = "m4a"
	}
	t, err := s.LLM.Transcribe(ctx, llm.TranscribeRequest{
		Ask:     "Write down this dictated list",
		Feature: FeatureTranscribe, Audio: audio, Filename: "dictation." + ext, MIME: mime, Language: "en",
		Prompt: "A grocery list: 2 L milk, a dozen eggs, 1 kg chicken thighs use by Friday, cilantro, a bag of frozen dumplings.",
	})
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(t.Text), nil
}

func clip(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > MaxLineLen {
		s = string(r[:MaxLineLen])
	}
	return s
}

func capitalize(s string) string {
	r := []rune(s)
	if len(r) == 0 {
		return s
	}
	return strings.ToUpper(string(r[0])) + string(r[1:])
}

func isNoRows(err error) bool { return errors.Is(err, pgx.ErrNoRows) }
