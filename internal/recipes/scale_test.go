package recipes_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/recipes"
)

func TestScaleTips(t *testing.T) {
	e := newEnv(t)
	recipe, _ := e.create(t, "Chicken curry", "800 g chicken thighs", "1 tsp salt")
	fake := &fakeLLM{reply: `{"tips": [
		{"step": 1, "text": "Brown the chicken in two batches so it sears."},
		{"step": 9, "text": "Out-of-range steps become general tips."},
		{"step": 0, "text": "  "}
	]}`}
	a := &recipes.Assistant{Pool: e.pool, LLM: fake, W: recipes.Writer{Res: resolve.Resolver{}}}
	eight := 8
	got, err := a.ScaleTips(e.ctx, e.hh, recipes.ScaleTipsInput{
		Recipe: recipe, Factor: 2.0049, Servings: &eight, Lines: []string{"1.6 kg chicken thighs", "1¾ tsp salt"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Step != 1 || got[1].Step != 0 {
		t.Fatalf("tips %+v", got)
	}
	req := fake.reqs[0]
	if req.Feature != recipes.FeatureScaleTips || req.Schema == nil {
		t.Fatalf("request %+v", req.Feature)
	}
	var sent struct {
		Factor   float64  `json:"factor"`
		Servings int      `json:"servings"`
		Want     int      `json:"scaled_servings"`
		Scaled   []string `json:"scaled_ingredients"`
		Steps    []string `json:"steps"`
	}
	if err := json.Unmarshal([]byte(req.Messages[1].Text), &sent); err != nil {
		t.Fatal(err)
	}
	if sent.Factor != 2 || sent.Servings != 4 || sent.Want != 8 || sent.Scaled[0] != "1.6 kg chicken thighs" ||
		len(sent.Steps) != 1 || !strings.HasPrefix(sent.Steps[0], "1. Cook it.") {
		t.Fatalf("prompt %+v", sent)
	}

	if _, err := a.ScaleTips(e.ctx, e.hh, recipes.ScaleTipsInput{Recipe: recipe, Factor: 11}); !errors.Is(err, recipes.ErrBadFactor) {
		t.Fatalf("factor: %v", err)
	}
	other := e.household(t)
	if _, err := a.ScaleTips(e.as(other), other, recipes.ScaleTipsInput{Recipe: recipe, Factor: 2}); !errors.Is(err, recipes.ErrRecipeNotFound) {
		t.Fatalf("other household: %v", err)
	}
	fake.err = llm.ErrUnavailable
	if _, err := a.ScaleTips(e.ctx, e.hh, recipes.ScaleTipsInput{Recipe: recipe, Factor: 2}); !errors.Is(err, llm.ErrUnavailable) {
		t.Fatalf("unavailable: %v", err)
	}
}
