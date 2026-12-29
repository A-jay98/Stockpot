package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/meals"
)

// MealAssistant is the LLM helpers of meal planning.
type MealAssistant interface {
	KeyItems(ctx context.Context, hh uuid.UUID, name string) ([]meals.KeyItem, error)
	Recipes(ctx context.Context, hh uuid.UUID, name string, keyItems []string, description string) ([]meals.Draft, error)
}

var _ MealAssistant = (*meals.Assistant)(nil)

func mealProblem(ctx context.Context, err error) (Problem, bool) {
	if errors.Is(err, meals.ErrInvalid) {
		return problemCtx(ctx, http.StatusUnprocessableEntity, CodeInvalidValue, err.Error()), true
	}
	return LLMProblem(ctx, err)
}

// SuggestMealKeyItems implements StrictServerInterface.
func (s *Server) SuggestMealKeyItems(ctx context.Context, req SuggestMealKeyItemsRequestObject) (SuggestMealKeyItemsResponseObject, error) {
	fail := func(p Problem) (SuggestMealKeyItemsResponseObject, error) {
		return SuggestMealKeyItemsdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if s.meals == nil {
		return fail(noLLM(ctx))
	}
	if req.Body == nil {
		return fail(problemCtx(ctx, http.StatusUnprocessableEntity, CodeInvalidValue, "name is required."))
	}
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	items, err := s.meals.KeyItems(ctx, hh, req.Body.Name)
	if err != nil {
		if p, ok := mealProblem(ctx, err); ok {
			return fail(p)
		}
		return nil, err
	}
	out := MealKeyItemSuggestions{Items: make([]MealKeyItemSuggestion, 0, len(items))}
	for _, i := range items {
		out.Items = append(out.Items, MealKeyItemSuggestion{Name: i.Name, IngredientId: i.IngredientID})
	}
	return SuggestMealKeyItems200JSONResponse(out), nil
}

// DraftMealRecipes implements StrictServerInterface.
func (s *Server) DraftMealRecipes(ctx context.Context, req DraftMealRecipesRequestObject) (DraftMealRecipesResponseObject, error) {
	fail := func(p Problem) (DraftMealRecipesResponseObject, error) {
		return DraftMealRecipesdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if s.meals == nil {
		return fail(noLLM(ctx))
	}
	if req.Body == nil {
		return fail(problemCtx(ctx, http.StatusUnprocessableEntity, CodeInvalidValue, "name is required."))
	}
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	var items []string
	if req.Body.KeyItems != nil {
		items = *req.Body.KeyItems
	}
	description := ""
	if req.Body.Description != nil {
		description = *req.Body.Description
	}
	drafts, err := s.meals.Recipes(ctx, hh, req.Body.Name, items, description)
	if err != nil {
		if p, ok := mealProblem(ctx, err); ok {
			return fail(p)
		}
		return nil, err
	}
	out := MealRecipeDrafts{Recipes: make([]MealRecipeDraft, 0, len(drafts))}
	for _, d := range drafts {
		out.Recipes = append(out.Recipes, MealRecipeDraft{
			Title: d.Title, Subtitle: d.Subtitle, Servings: d.Servings, TotalMinutes: d.TotalMinutes,
			Ingredients: d.Ingredients, Steps: d.Steps,
		})
	}
	return DraftMealRecipes200JSONResponse(out), nil
}
