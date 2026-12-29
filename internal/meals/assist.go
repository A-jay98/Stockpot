// Package meals holds the LLM helpers of meal planning: the key items of a
// typed meal and recipe drafts for it (architecture-meal-planning §9). Only
// the meal name, key item names and what the user typed go to the model.
package meals

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/recipes"
)

// LLM features. Both are Interactive: a person taps and waits.
var (
	FeatureKeyItems = llm.Feature{Name: "meals_key_items", CacheTTL: 30 * 24 * time.Hour}
	FeatureRecipes  = llm.Feature{Name: "meals_recipes", CacheTTL: 24 * time.Hour}
)

// Limits on what is sent to the model and kept from it.
const (
	maxName        = 120
	maxKeyItems    = 30
	maxDescription = 2000
	maxSuggested   = 6
	maxDrafts      = 2
	maxTitle       = 200
	maxSubtitle    = 300
	maxLines       = 40
	maxLineLen     = 500
	maxSteps       = 40
	maxStepLen     = 1000
	maxServings    = 100
	maxMinutes     = 10000
)

// ErrInvalid is input the API answers with 422.
var ErrInvalid = errors.New("invalid meal request")

// KeyItem is one suggested thing to buy.
type KeyItem struct {
	Name         string
	IngredientID *uuid.UUID
}

// Draft is a recipe the model wrote. Nothing is saved until the user saves it.
type Draft struct {
	Title        string
	Subtitle     string
	Servings     *int
	TotalMinutes *int
	Ingredients  []string
	Steps        []string
}

// Assistant serves the two helpers.
type Assistant struct {
	Pool *pgxpool.Pool
	LLM  recipes.Completer
	Res  catalog.Resolver
}

const keyItemsSystem = `A home cook plans the meal in "meal" and wants to know what to buy for it.
List the main ingredients they would have to buy, at most 6, most important first, as short shopping-list names without amounts (like "pasta", "cheddar", "milk").
Leave out pantry staples (water, salt, pepper, cooking oil). If "meal" is not food, return an empty list.`

var keyItemsSchema = json.RawMessage(`{
  "type": "object",
  "additionalProperties": false,
  "required": ["items"],
  "properties": {
    "items": {"type": "array", "maxItems": 6, "items": {"type": "string"}}
  }
}`)

// KeyItems suggests what to buy for a meal, without the household's assumed
// staples. The result can be empty.
func (a *Assistant) KeyItems(ctx context.Context, hh uuid.UUID, name string) ([]KeyItem, error) {
	name, err := mealName(name)
	if err != nil {
		return nil, err
	}
	// Lowercased so the same meal hits the cache however it was typed.
	prompt, _ := json.Marshal(struct {
		Meal string `json:"meal"`
	}{strings.ToLower(name)})
	var reply struct {
		Items []string `json:"items"`
	}
	resp, err := a.complete(ctx, FeatureKeyItems, fmt.Sprintf("What do we need to buy to make %q?", name), keyItemsSchema, keyItemsSystem, prompt, 300, &reply)
	if err != nil {
		return nil, err
	}

	out := []KeyItem{}
	err = pgx.BeginFunc(ctx, a.Pool, func(tx pgx.Tx) error {
		staples, err := recipes.StapleIngredients(ctx, tx, hh)
		if err != nil {
			return err
		}
		seen := map[string]bool{}
		for _, n := range clip(reply.Items, len(reply.Items), maxName) {
			if len(out) == maxSuggested {
				break
			}
			m, err := a.Res.Resolve(ctx, tx, hh, n, nil)
			if err != nil {
				return err
			}
			item, key := KeyItem{Name: n}, strings.ToLower(n)
			if m != nil {
				if staples[m.IngredientID] {
					continue
				}
				item.IngredientID, key = &m.IngredientID, m.IngredientID.String()
			}
			if !seen[key] {
				seen[key] = true
				out = append(out, item)
			}
		}
		return audit.Record(ctx, tx, "meal.key_items", audit.Target{Type: "household", ID: hh.String()}, nil,
			map[string]any{"items": len(out), "provider": resp.Provider, "cached": resp.Cached})
	})
	return out, err
}

const recipesSystem = `You write recipes for a home cook who plans the meal in "meal".
If "description" is present it is how they make it: write exactly 1 recipe of what they described, filling in sensible amounts and not changing the dish.
Otherwise write 2 clearly different versions of the meal (for example a quick one and an oven-baked one).
Use the items in "key_items" if present.
Each recipe: "title" (short), "subtitle" (one line saying what sets it apart), "servings", "total_minutes", "ingredients" (one line each with amount and unit, like "2 tbsp olive oil", "250 g macaroni"), "steps" (short imperative steps).`

var recipesSchema = json.RawMessage(`{
  "type": "object",
  "additionalProperties": false,
  "required": ["recipes"],
  "properties": {
    "recipes": {
      "type": "array",
      "maxItems": 2,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "subtitle", "servings", "total_minutes", "ingredients", "steps"],
        "properties": {
          "title": {"type": "string"},
          "subtitle": {"type": "string"},
          "servings": {"type": "integer"},
          "total_minutes": {"type": "integer"},
          "ingredients": {"type": "array", "items": {"type": "string"}},
          "steps": {"type": "array", "items": {"type": "string"}}
        }
      }
    }
  }
}`)

// Recipes writes drafts for a meal: two versions, or one of what the user
// described. Nothing is saved.
func (a *Assistant) Recipes(ctx context.Context, hh uuid.UUID, name string, keyItems []string, description string) ([]Draft, error) {
	name, err := mealName(name)
	if err != nil {
		return nil, err
	}
	description = strings.TrimSpace(description)
	if len([]rune(description)) > maxDescription {
		return nil, fmt.Errorf("%w: the description is longer than %d characters", ErrInvalid, maxDescription)
	}
	items := clip(keyItems, maxKeyItems, maxName)
	slices.Sort(items) // a stable prompt is a cacheable prompt
	want := maxDrafts
	if description != "" {
		want = 1
	}
	prompt, _ := json.Marshal(struct {
		Meal        string   `json:"meal"`
		KeyItems    []string `json:"key_items,omitempty"`
		Description string   `json:"description,omitempty"`
	}{name, items, description})
	var reply struct {
		Recipes []struct {
			Title        string   `json:"title"`
			Subtitle     string   `json:"subtitle"`
			Servings     int      `json:"servings"`
			TotalMinutes int      `json:"total_minutes"`
			Ingredients  []string `json:"ingredients"`
			Steps        []string `json:"steps"`
		} `json:"recipes"`
	}
	question := fmt.Sprintf("Write recipes for %q", name)
	if description != "" {
		question = fmt.Sprintf("Write a recipe for %q as we make it:\n%s", name, description)
	}
	resp, err := a.complete(ctx, FeatureRecipes, question, recipesSchema, recipesSystem, prompt, 3000, &reply)
	if err != nil {
		return nil, err
	}

	out := []Draft{}
	for _, r := range reply.Recipes {
		if len(out) == want {
			break
		}
		d := Draft{
			Title: cut(r.Title, maxTitle), Subtitle: cut(r.Subtitle, maxSubtitle),
			Ingredients: clip(r.Ingredients, maxLines, maxLineLen), Steps: clip(r.Steps, maxSteps, maxStepLen),
		}
		if d.Title == "" || len(d.Ingredients) == 0 {
			continue // a malformed draft is dropped, not fatal
		}
		if r.Servings >= 1 && r.Servings <= maxServings {
			d.Servings = &r.Servings
		}
		if r.TotalMinutes >= 1 && r.TotalMinutes <= maxMinutes {
			d.TotalMinutes = &r.TotalMinutes
		}
		out = append(out, d)
	}
	err = pgx.BeginFunc(ctx, a.Pool, func(tx pgx.Tx) error {
		return audit.Record(ctx, tx, "meal.recipes", audit.Target{Type: "household", ID: hh.String()}, nil,
			map[string]any{"drafts": len(out), "described": description != "", "provider": resp.Provider, "cached": resp.Cached})
	})
	return out, err
}

func (a *Assistant) complete(ctx context.Context, f llm.Feature, ask string, schema json.RawMessage, system string, prompt []byte, maxTokens int, reply any) (llm.Response, error) {
	resp, err := a.LLM.Complete(ctx, llm.Request{
		Ask: ask, Feature: f, Schema: schema, SchemaName: f.Name, MaxTokens: maxTokens,
		Messages: []llm.Message{{Role: llm.RoleSystem, Text: system}, {Role: llm.RoleUser, Text: string(prompt)}},
	})
	if err != nil {
		return resp, err
	}
	if err := json.Unmarshal(resp.JSON, reply); err != nil {
		return resp, fmt.Errorf("%w: %w", llm.ErrBadOutput, err)
	}
	return resp, nil
}

func mealName(s string) (string, error) {
	s = strings.Join(strings.Fields(s), " ")
	if s == "" || len([]rune(s)) > maxName {
		return "", fmt.Errorf("%w: the name must be 1-%d characters", ErrInvalid, maxName)
	}
	return s, nil
}

// cut trims s to at most n runes.
func cut(s string, n int) string {
	r := []rune(strings.TrimSpace(s))
	return string(r[:min(len(r), n)])
}

// clip keeps at most n non-empty trimmed strings of at most size runes.
func clip(in []string, n, size int) []string {
	out := []string{}
	for _, s := range in {
		if len(out) == n {
			break
		}
		if s = strings.TrimSpace(s); s != "" && len([]rune(s)) <= size {
			out = append(out, s)
		}
	}
	return out
}
