package recipes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/recipes/lines"
)

// FeatureScaleTips is "Tips for this batch": what to change besides the
// amounts when a recipe is scaled (pans, times, batches, amounts in steps).
// Interactive; the answer only depends on the recipe and the factor.
var FeatureScaleTips = llm.Feature{Name: "recipes_scale", CacheTTL: 30 * 24 * time.Hour}

// Scale tip limits.
const (
	MinScaleFactor  = 0.1
	MaxScaleFactor  = 10
	maxScaleTips    = 6
	maxScaleTip     = 300
	maxScaleLines   = 200
	maxScaleLineLen = 300
)

// ErrBadFactor rejects a scale factor outside MinScaleFactor-MaxScaleFactor.
var ErrBadFactor = errors.New("factor out of range")

// ScaleTip is one tip; Step is the 1-based method step it is about, or 0.
type ScaleTip struct {
	Step int
	Text string
}

// ScaleTipsInput asks for tips for a recipe version scaled by Factor.
// Lines are the ingredient lines as the app scaled them (amounts already
// rounded and seasoning scaled gently), so the model reviews rather than
// redoes them; empty means the version's own lines.
type ScaleTipsInput struct {
	Recipe   uuid.UUID
	Version  *uuid.UUID
	Factor   float64
	Servings *int
	Lines    []string
}

const scaleSystem = `You help a home cook scale a recipe. The app already scaled the ingredient amounts ("scaled_ingredients": rounded to kitchen measures; salt, spices, leavening and garlic/chili scaled a little less than the batch). Times, temperatures, pan sizes and any amounts written inside the steps were NOT changed.
Give at most 6 short, practical tips for cooking this batch, only where something really changes:
- pan, pot or dish size (or splitting into two), and cooking in batches so the pan isn't crowded;
- cooking times and doneness cues (bigger roasts and deeper pans take longer; more liquid takes longer to boil and reduce; cookies and per-piece times stay the same); oven temperature normally stays the same;
- amounts mentioned in the steps ("add half the sauce", "reserve 2 tbsp"), scaled;
- a scaled ingredient that should be adjusted (e.g. less liquid when reducing, more oil isn't needed for a bigger pan, an egg that can't be split: use a beaten egg and measure).
"step" is the 1-based number of the method step the tip is about, or 0 for a general tip. Each "text" is one or two sentences in plain English, with concrete numbers for this batch. No tips about seasoning to taste unless it matters. If nothing besides the amounts needs changing, return an empty list.`

var scaleSchema = json.RawMessage(`{
  "type": "object",
  "additionalProperties": false,
  "required": ["tips"],
  "properties": {
    "tips": {
      "type": "array",
      "maxItems": 6,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["step", "text"],
        "properties": {
          "step": {"type": "integer"},
          "text": {"type": "string"}
        }
      }
    }
  }
}`)

// ScaleTips asks the model what else changes when a version (the current
// one when Version is nil) is cooked at Factor times the recipe. Read-only:
// nothing is stored besides the gateway's cache.
func (a *Assistant) ScaleTips(ctx context.Context, hh uuid.UUID, in ScaleTipsInput) ([]ScaleTip, error) {
	if math.IsNaN(in.Factor) || in.Factor < MinScaleFactor || in.Factor > MaxScaleFactor {
		return nil, ErrBadFactor
	}
	var (
		title    string
		servings *int
		ingRaw   []byte
		stepRaw  []byte
	)
	err := a.Pool.QueryRow(ctx, `SELECT v.title, v.servings, v.ingredients, v.steps FROM recipe r
		JOIN recipe_version v ON v.recipe_id = r.id AND v.id = coalesce($3, r.current_version_id) AND v.deleted_at IS NULL
		WHERE r.id = $1 AND r.household_id = $2 AND r.deleted_at IS NULL`, in.Recipe, hh, in.Version).
		Scan(&title, &servings, &ingRaw, &stepRaw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrRecipeNotFound
	}
	if err != nil {
		return nil, err
	}
	var ls []lines.Line
	if err := json.Unmarshal(ingRaw, &ls); err != nil {
		return nil, fmt.Errorf("version ingredients: %w", err)
	}
	var steps []Step
	if err := json.Unmarshal(stepRaw, &steps); err != nil {
		return nil, fmt.Errorf("version steps: %w", err)
	}
	if len(steps) == 0 {
		return []ScaleTip{}, nil // nothing to cook differently
	}
	orig := make([]string, 0, len(ls))
	for _, l := range ls {
		orig = append(orig, l.Raw)
	}
	scaled := clip(in.Lines, maxScaleLines, maxScaleLineLen)
	if len(scaled) == 0 {
		scaled = orig
	}
	stepTexts := make([]string, 0, len(steps))
	for i, s := range steps {
		t := fmt.Sprintf("%d. %s", i+1, s.Text)
		if s.Minutes != nil {
			t += fmt.Sprintf(" (%d min)", *s.Minutes)
		}
		stepTexts = append(stepTexts, t)
	}
	f := math.Round(in.Factor*100) / 100 // a stable prompt is a cacheable prompt
	prompt, _ := json.Marshal(struct {
		Recipe       string   `json:"recipe"`
		Servings     *int     `json:"servings,omitempty"`
		Factor       float64  `json:"factor"`
		WantServings *int     `json:"scaled_servings,omitempty"`
		Ingredients  []string `json:"ingredients"`
		Scaled       []string `json:"scaled_ingredients"`
		Steps        []string `json:"steps"`
	}{title, servings, f, in.Servings, orig, scaled, stepTexts})

	resp, err := a.LLM.Complete(ctx, llm.Request{
		Ask:     fmt.Sprintf("What should change when cooking %s at %g× the amounts?", title, f),
		Feature: FeatureScaleTips, Schema: scaleSchema, SchemaName: "recipes_scale", MaxTokens: 900,
		Messages: []llm.Message{{Role: llm.RoleSystem, Text: scaleSystem}, {Role: llm.RoleUser, Text: string(prompt)}},
	})
	if err != nil {
		return nil, err
	}
	var reply struct {
		Tips []struct {
			Step int    `json:"step"`
			Text string `json:"text"`
		} `json:"tips"`
	}
	if err := json.Unmarshal(resp.JSON, &reply); err != nil {
		return nil, fmt.Errorf("%w: %w", llm.ErrBadOutput, err)
	}
	out := []ScaleTip{}
	for _, t := range reply.Tips {
		text := strings.TrimSpace(t.Text)
		if text == "" || len(out) == maxScaleTips {
			continue
		}
		step := t.Step
		if step < 0 || step > len(steps) {
			step = 0
		}
		out = append(out, ScaleTip{Step: step, Text: truncateRunes(text, maxScaleTip)})
	}
	return out, nil
}

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return strings.TrimSpace(string(r[:n-1])) + "…"
}
