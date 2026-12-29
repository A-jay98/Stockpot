package importer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/recipes"
)

// LLM features (architecture-m2 §12). Names are lower_snake like every
// metered feature.
var (
	FeatureParse      = llm.Feature{Name: "recipes_parse", CacheTTL: 90 * 24 * time.Hour}
	FeatureTranslate  = llm.Feature{Name: "recipes_translate", CacheTTL: 90 * 24 * time.Hour}
	FeaturePhoto      = llm.Feature{Name: "recipes_photo"}
	FeatureTranscribe = llm.Feature{Name: "recipes_transcribe", CacheTTL: 90 * 24 * time.Hour}
	// FeatureReel reads a reel's caption, transcript and video frames together.
	FeatureReel = llm.Feature{Name: "recipes_reel", CacheTTL: 90 * 24 * time.Hour}
)

// LLM is the part of llm.Router the importer uses.
type LLM interface {
	Complete(ctx context.Context, req llm.Request) (llm.Response, error)
	Transcribe(ctx context.Context, req llm.TranscribeRequest) (llm.Transcription, error)
}

var _ LLM = (*llm.Router)(nil)

// parsed is the LLM's recipe: the strict schema below. Unknown values are
// empty strings, empty arrays and zeros, which every OpenAI-compatible
// endpoint accepts.
type parsed struct {
	IsRecipe     bool     `json:"is_recipe"`
	Lang         string   `json:"lang"`
	Title        string   `json:"title"`
	Subtitle     string   `json:"subtitle"`
	Servings     int      `json:"servings"`
	TotalMinutes int      `json:"total_minutes"`
	Ingredients  []group  `json:"ingredients"`
	Steps        []step   `json:"steps"`
	Notes        string   `json:"notes"`
	Tags         []string `json:"tags"`
}

type group struct {
	Group string `json:"group"`
	Items []item `json:"items"`
}

// item is one ingredient: the line as written plus its normalized parts.
type item struct {
	Text string `json:"text"`
	Qty  string `json:"qty"`
	Unit string `json:"unit"`
	Name string `json:"name"`
	Note string `json:"note"`
}

type step struct {
	Text    string `json:"text"`
	Minutes int    `json:"minutes"`
}

// itemUnits are the units the LLM may give: the line parser's unit codes,
// plus measures it keeps as a note. "" is a count ("3 onions") or no amount.
var itemUnits = []string{
	"", "g", "kg", "ml", "l", "tsp", "tbsp", "cup", "oz", "lb", "clove", "can", "bunch", "slice", "pack", "jar",
	"bottle", "box", "bag", "head", "pinch", "dash", "handful", "sprig",
}

var recipeProps = `
 "lang":{"type":"string"},
 "title":{"type":"string"},
 "subtitle":{"type":"string"},
 "servings":{"type":"integer"},
 "total_minutes":{"type":"integer"},
 "ingredients":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["group","items"],
   "properties":{"group":{"type":"string"},"items":{"type":"array","items":{"type":"object","additionalProperties":false,
     "required":["text","qty","unit","name","note"],
     "properties":{"text":{"type":"string"},"qty":{"type":"string"},"unit":{"type":"string","enum":` + mustJSON(itemUnits) + `},
       "name":{"type":"string"},"note":{"type":"string"}}}}}}},
 "steps":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["text","minutes"],
   "properties":{"text":{"type":"string"},"minutes":{"type":"integer"}}}},
 "notes":{"type":"string"}`

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

var parseSchema = json.RawMessage(`{"type":"object","additionalProperties":false,
 "required":["is_recipe","lang","title","subtitle","servings","total_minutes","ingredients","steps","notes","tags"],
 "properties":{"is_recipe":{"type":"boolean"},` + recipeProps + `,
 "tags":{"type":"array","items":{"type":"string"}}}}`)

var translateSchema = json.RawMessage(`{"type":"object","additionalProperties":false,
 "required":["lang","title","subtitle","servings","total_minutes","ingredients","steps","notes","tags"],
 "properties":{` + recipeProps + `,
 "tags":{"type":"array","items":{"type":"string"}}}}`)

// ItemRules explain the structured ingredient fields; every prompt that
// writes ingredient lines shares them.
const ItemRules = `- Each ingredient item has:
  - qty: the amount as a plain number with ASCII digits ("2", "0.5", "1 1/2") or a range ("2-3"); "" when no amount is given. Turn number words in any language into digits: "three", "سه تا" and "سه عدد" are "3"; "half", "نصف" and "نیم" are "0.5"; "دوکیلو" (two kilos) is qty "2" with unit "kg".
  - unit: one of g, kg, ml, l, tsp, tbsp, cup, oz, lb, clove, can, bunch, slice, pack, jar, bottle, box, bag, head, pinch, dash, handful, sprig; "" for a plain count ("3 onions") or no amount. Expand abbreviations and translate units from any language: Persian "ق غ", "ق.غ", "قغ", "قاشق غذاخوری" = tbsp; "ق چ", "ق.چ", "قچ", "قاشق چایخوری", "قاشق چای خوری" = tsp; "پیمانه" and "لیوان" = cup; "گرم" = g; "کیلو" and "کیلوگرم" = kg; "حبه" = clove; "بسته" = pack; "قوطی" = can; "عدد", "تا", "دانه" = "" (a count); "یک پر" = pinch.
  - name: the ingredient only, without amount, unit or preparation ("garlic", not "1 tbsp grated garlic").
  - note: preparation and extras ("grated", "finely chopped", "to taste", "optional"), else "".
- Remove emojis, hashtags and decorative symbols from every field.`

const parseRules = `Rules:
- is_recipe: false when the content is not a recipe (then leave everything else empty).
- lang: the ISO 639-1 code of the recipe's language as written (fa for Persian, en for English).
- Keep the recipe in its original language and wording; do not translate or "improve" anything. Names and notes stay in the recipe's language.
- ingredients: one item per ingredient line. text: the line as written (without emojis or bullets). Use groups only when the recipe has sections ("For the sauce"); otherwise one group with an empty name.
` + ItemRules + `
- steps: one entry per step, without numbering. minutes: a timer the step states (simmer 20 minutes → 20), else 0. Never invent steps the content doesn't support.
- servings: how many people or portions the recipe says it serves or makes, in any language or wording ("serves 4", "for 4 people", "4 portions", "makes 12 cookies", "برای ۴ نفر", "۴ نفره"); for a range ("4-6") the lower number. 0 when the content doesn't say; never guess from the amounts.
- total_minutes: as stated, else 0. subtitle: a one-line description if given, else empty.
- notes: tips or variations the author gives, else empty. tags: up to 5 short lower-case tags (cuisine, course, main ingredient).
Reply with JSON only.`

const parseSystem = `You turn recipe text (a web page's main text, a social media caption and transcript, or pasted notes) into structured data for a household cooking app.
` + parseRules

const photoSystem = `You read photos of a recipe (a cookbook page, a handwritten card or a screenshot) and turn them into structured data for a household cooking app. The photos are pages of the same recipe, in order.
` + parseRules

const reelSystem = `You turn an Instagram cooking post into structured data for a household cooking app. You get the caption, a transcript of what is said in its video(s), and frames sampled in order from the video(s). A post can hold several videos; together they are one recipe.
- Captions often list only the ingredients. Write the method from what the cook says (transcript) and does on screen (frames, including any text overlays), in order, as clear imperative steps. Use amounts, times and heat levels that are said or shown.
- Take ingredients from the caption and add any the cook uses in the video but the caption leaves out.
- The transcript is machine speech recognition: fix obvious mishearings from context.
` + parseRules

const translateSystem = `You translate a recipe into natural English for a household in Canada.
- Translate title, subtitle, every ingredient, every step and the notes. Keep group names, translated.
- Ingredients come with text (as written) and maybe qty/unit/name/note already filled. Reply with the same fields in English: text is the English line as a cook would write it ("1 tbsp grated garlic"); keep qty and unit when given, else fill them from the text.
` + ItemRules + `
- Keep every quantity and number. Do not convert between unit systems. Keep the same number of ingredient items and steps, in the same order.
- For dishes and ingredients known by their original name (khoresh gheymeh, sabzi, sumac, tahdig, kashk), keep that name and add a short English gloss in parentheses the first time, e.g. "dried limes (limoo amani)".
- tags: the given tags in short lower-case English.
- lang must be "en"; servings, total_minutes and step minutes are unchanged.
Reply with JSON only.`

// toDraft maps an LLM reply onto a draft.
func (p *parsed) toDraft(via string) *Draft {
	d := &Draft{
		Via: via, Lang: normLang(p.Lang), Title: truncate(clean(p.Title), 200), Subtitle: truncate(clean(p.Subtitle), 300),
		Notes: truncate(strings.TrimSpace(p.Notes), 10000), Tags: cleanTags(p.Tags), Parsed: p.Ingredients,
	}
	if p.Servings >= 1 && p.Servings <= 100 {
		n := p.Servings
		d.Servings = &n
	}
	if p.TotalMinutes > 0 && p.TotalMinutes <= 10000 {
		n := p.TotalMinutes
		d.TotalMinutes = &n
	}
	d.Ingredients = flattenGroups(p.Ingredients, item.line)
	for _, s := range p.Steps {
		t := strings.TrimSpace(s.Text)
		if t == "" {
			continue
		}
		st := recipes.Step{Text: truncate(t, 4000)}
		if s.Minutes > 0 && s.Minutes <= 10000 {
			m := s.Minutes
			st.Minutes = &m
		}
		d.Steps = append(d.Steps, st)
	}
	return d
}

// written is the ingredient lines as the source wrote them.
func (d *Draft) written() []string {
	if d.Parsed == nil {
		return d.Ingredients
	}
	return flattenGroups(d.Parsed, func(it item) string {
		if t := cleanField(it.Text); t != "" {
			return t
		}
		return it.line()
	})
}

func flattenGroups(gs []group, text func(item) string) []string {
	var out []string
	named := 0
	for _, g := range gs {
		if strings.TrimSpace(g.Group) != "" {
			named++
		}
	}
	for _, g := range gs {
		if name := strings.TrimRight(cleanField(g.Group), ":"); name != "" && (named > 1 || len(gs) > 1) {
			out = append(out, truncate(name, 200)+":")
		}
		for _, it := range g.Items {
			if l := text(it); l != "" {
				out = append(out, truncate(l, 500))
			}
		}
	}
	return out
}

var (
	qtyPattern = regexp.MustCompile(`^\d+(?:[.,]\d+)?(?: \d+/\d+)?$|^\d+/\d+$`)
	// lineMeasures are units the line parser keeps as a note, so they need a quantity to parse.
	lineMeasures = map[string]bool{"pinch": true, "dash": true, "handful": true, "sprig": true}
)

// line builds the ingredient line the recipe parser reads back into the
// same quantity, unit, name and note: "1 tbsp garlic, grated".
func (it item) line() string {
	name := strings.Trim(strings.ReplaceAll(cleanField(it.Name), ",", " "), " .;:-")
	if name == "" {
		return cleanField(it.Text)
	}
	qty := normQty(it.Qty)
	unit := ""
	if slices.Contains(itemUnits, it.Unit) {
		unit = it.Unit
	}
	if unit != "" && qty == "" && lineMeasures[unit] {
		qty = "1"
	}
	if qty == "" {
		unit = "" // a unit without an amount reads as part of the name
	}
	l := strings.Join(strings.Fields(qty+" "+unit+" "+name), " ")
	if note := cleanField(it.Note); note != "" {
		l += ", " + note
	}
	return l
}

// ItemUnits are the units ItemRules allows.
func ItemUnits() []string { return slices.Clone(itemUnits) }

// ItemLine writes structured fields as an ingredient line, like imports do.
func ItemLine(qty, unit, name, note string) string {
	return item{Qty: qty, Unit: unit, Name: name, Note: note}.line()
}

// normQty returns a quantity the line parser reads ("1 1/2", "2-3"), or "".
func normQty(q string) string {
	q = strings.Join(strings.Fields(asciiDigits(strings.TrimSpace(q))), " ")
	lo, hi, isRange := strings.Cut(strings.ReplaceAll(q, " - ", "-"), "-")
	if isRange {
		if qtyPattern.MatchString(strings.TrimSpace(lo)) && qtyPattern.MatchString(strings.TrimSpace(hi)) {
			return strings.TrimSpace(lo) + "-" + strings.TrimSpace(hi)
		}
		return ""
	}
	if qtyPattern.MatchString(q) && strings.Trim(q, "0., /") != "" {
		return q
	}
	return ""
}

func asciiDigits(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r >= '۰' && r <= '۹':
			return '0' + (r - '۰')
		case r >= '٠' && r <= '٩':
			return '0' + (r - '٠')
		case r == '٫':
			return '.'
		case r == '⁄':
			return '/'
		}
		return r
	}, s)
}

func cleanTags(in []string) []string {
	var out []string
	seen := map[string]bool{}
	for _, t := range in {
		t = strings.ToLower(cleanField(strings.TrimPrefix(strings.TrimSpace(t), "#")))
		if t == "" || len([]rune(t)) > 40 || seen[t] {
			continue
		}
		seen[t] = true
		out = append(out, t)
		if len(out) == 8 {
			break
		}
	}
	return out
}

// textGroups wraps lines (group headers included) as translation input.
func textGroups(lines []string) []group {
	gs := []group{{Items: []item{}}}
	for _, l := range lines {
		if strings.HasSuffix(l, ":") && len(l) > 1 {
			gs = append(gs, group{Group: strings.TrimSuffix(l, ":"), Items: []item{}})
			continue
		}
		gs[len(gs)-1].Items = append(gs[len(gs)-1].Items, item{Text: l})
	}
	if len(gs) > 1 && len(gs[0].Items) == 0 {
		gs = gs[1:]
	}
	return gs
}

// ErrNotARecipe means the LLM read the content and found no recipe.
var ErrNotARecipe = fmt.Errorf("no recipe found")

// maxAskText is how much of an import's text the LLM log shows as the question.
const maxAskText = 300

func (s *Service) parseText(ctx context.Context, text, hint string, prio llm.Priority) (*Draft, error) {
	user := text
	if hint != "" {
		user = hint + "\n\n" + text
	}
	resp, err := s.complete(ctx, StepParse, llm.Request{
		Ask:     "Read the recipe in this text:\n" + truncate(text, maxAskText),
		Feature: FeatureParse, Schema: parseSchema, SchemaName: "recipe", Priority: prio, MaxTokens: 4096,
		Messages: []llm.Message{{Role: llm.RoleSystem, Text: parseSystem}, {Role: llm.RoleUser, Text: capText(user, maxLLMText)}},
	})
	if err != nil {
		return nil, err
	}
	return parsedReply(ctx, resp, "llm")
}

// parsedReply decodes a reply and notes in the LLM log when it isn't used.
func parsedReply(ctx context.Context, resp llm.Response, via string) (*Draft, error) {
	d, err := decodeParsed(resp.JSON, via)
	if err != nil {
		resp.Log.Note(ctx, llm.LogNote{Text: "Not used: " + err.Error()})
	}
	return d, err
}

func decodeParsed(raw json.RawMessage, via string) (*Draft, error) {
	var p parsed
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, fmt.Errorf("%w: %w", llm.ErrBadOutput, err)
	}
	if !p.IsRecipe {
		return nil, ErrNotARecipe
	}
	d := p.toDraft(via)
	if !d.usable() {
		return nil, ErrNotARecipe
	}
	return d, nil
}

// Photo is one image of a photo import.
type Photo struct {
	Ref  blob.Ref
	MIME string
}

func (s *Service) parsePhotos(ctx context.Context, photos []Photo, prio llm.Priority) (*Draft, error) {
	msg := llm.Message{Role: llm.RoleUser, Text: "The recipe photos:"}
	for _, p := range photos {
		msg.Images = append(msg.Images, llm.Image{Ref: p.Ref, MIME: p.MIME})
	}
	resp, err := s.complete(ctx, StepParse, llm.Request{
		Ask:     fmt.Sprintf("Read the recipe in %d photo(s)", len(photos)),
		Feature: FeaturePhoto, Schema: parseSchema, SchemaName: "recipe", Priority: prio, MaxTokens: 4096,
		Messages: []llm.Message{{Role: llm.RoleSystem, Text: photoSystem}, msg},
	})
	if err != nil {
		return nil, err
	}
	return parsedReply(ctx, resp, "photo")
}

// Original is version.original: the untranslated recipe (architecture-m2 §3).
type Original struct {
	Lang        string         `json:"lang"`
	Title       string         `json:"title"`
	Subtitle    string         `json:"subtitle,omitempty"`
	Ingredients []string       `json:"ingredients"`
	Steps       []recipes.Step `json:"steps"`
	Notes       string         `json:"notes,omitempty"`
}

// translate returns d in English; d itself is the original.
func (s *Service) translate(ctx context.Context, d *Draft, prio llm.Priority) (*Draft, error) {
	in := map[string]any{
		"lang": d.Lang, "title": d.Title, "subtitle": d.Subtitle, "ingredients": d.translationInput(),
		"steps": stepsIn(d.Steps), "notes": d.Notes, "tags": d.Tags, "servings": deref(d.Servings), "total_minutes": deref(d.TotalMinutes),
	}
	body, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	decode := func(raw json.RawMessage) (*Draft, error) {
		var p parsed
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
		en := p.toDraft(d.Via)
		if en.Title == "" || len(en.Ingredients)+len(en.Steps) == 0 {
			return nil, errors.New("empty translation")
		}
		// A dropped line would silently lose an ingredient or a step the
		// original still has. (Group headers may merge, so count items only.)
		if a, b := countItems(en.Ingredients), countItems(d.written()); a != b || len(en.Steps) != len(d.Steps) {
			return nil, fmt.Errorf("translation has %d ingredients and %d steps, the original %d and %d", a, len(en.Steps), b, len(d.Steps))
		}
		return en, nil
	}
	resp, err := s.complete(ctx, StepTranslate, llm.Request{
		Ask:     fmt.Sprintf("Translate this recipe into English:\n%s", d.Title),
		Feature: FeatureTranslate, Schema: translateSchema, SchemaName: "recipe_en", Priority: prio, MaxTokens: 6144,
		Messages: []llm.Message{{Role: llm.RoleSystem, Text: translateSystem}, {Role: llm.RoleUser, Text: string(body)}},
		// Checked inside the router so a reply that drops a line isn't cached.
		Check: func(raw json.RawMessage) error { _, err := decode(raw); return err },
	})
	if err != nil {
		return nil, err
	}
	en, err := decode(resp.JSON)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", llm.ErrBadOutput, err)
	}
	// What the translation must not change.
	en.Lang, en.Servings, en.TotalMinutes, en.ImageURL = "en", d.Servings, d.TotalMinutes, d.ImageURL
	if len(en.Tags) == 0 {
		en.Tags = d.Tags
	}
	return en, nil
}

func (d *Draft) translationInput() []group {
	if d.Parsed != nil {
		return d.Parsed
	}
	return textGroups(d.Ingredients)
}

func countItems(lines []string) int {
	n := 0
	for _, l := range lines {
		if !strings.HasSuffix(l, ":") {
			n++
		}
	}
	return n
}

func stepsIn(ss []recipes.Step) []step {
	out := make([]step, 0, len(ss))
	for _, s := range ss {
		out = append(out, step{Text: s.Text, Minutes: deref(s.Minutes)})
	}
	return out
}

func deref(p *int) int {
	if p == nil {
		return 0
	}
	return *p
}
