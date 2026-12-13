package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/recipes"
)

// CodeNotPublishable answers publishing an unsaved idea.
const CodeNotPublishable = "not_publishable"

// PublicRecipes serves public recipes (/api/v1/public-recipes*, /api/v1/recipes/{id}/public).
type PublicRecipes interface {
	List(ctx context.Context, hh uuid.UUID, q string) ([]recipes.PublicSummary, error)
	Get(ctx context.Context, hh, id uuid.UUID) (recipes.PublicRecipe, error)
	Status(ctx context.Context, hh, id uuid.UUID) (recipes.PublicStatus, error)
	Publish(ctx context.Context, hh uuid.UUID, user *uuid.UUID, id uuid.UUID) (recipes.PublicStatus, error)
	Unpublish(ctx context.Context, hh, id uuid.UUID) (recipes.PublicStatus, error)
}

var _ PublicRecipes = (*recipes.Public)(nil)

// publicProblem maps public-recipe errors to problems; ok is false for unexpected errors.
func publicProblem(ctx context.Context, err error) (Problem, bool) {
	switch {
	case errors.Is(err, recipes.ErrRecipeNotFound):
		return problemCtx(ctx, http.StatusNotFound, CodeNotFound, "This recipe isn't public any more."), true
	case errors.Is(err, recipes.ErrNotPublishable):
		return problemCtx(ctx, http.StatusUnprocessableEntity, CodeNotPublishable, "Save this recipe before sharing it with everyone."), true
	}
	return Problem{}, false
}

func toPublicSummary(s recipes.PublicSummary) PublicRecipeSummary {
	return PublicRecipeSummary{
		Id: s.ID, Title: s.Title, Subtitle: s.Subtitle, Servings: s.Servings, TotalMinutes: s.TotalMinutes,
		Tags: s.Tags, Author: s.Author, PublishedAt: s.PublishedAt, LineCount: s.Lines, Mine: s.Mine, MyCopyId: s.MyCopy,
	}
}

func toPublicStatus(s recipes.PublicStatus) RecipePublicStatus {
	return RecipePublicStatus{Published: s.Published, PublishedAt: s.PublishedAt, Copies: s.Copies}
}

// ListPublicRecipes implements StrictServerInterface.
func (s *Server) ListPublicRecipes(ctx context.Context, req ListPublicRecipesRequestObject) (ListPublicRecipesResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	q := ""
	if req.Params.Q != nil {
		q = *req.Params.Q
	}
	list, err := s.public.List(ctx, hh, q)
	if err != nil {
		return nil, err
	}
	out := PublicRecipeList{Recipes: make([]PublicRecipeSummary, 0, len(list))}
	for _, r := range list {
		out.Recipes = append(out.Recipes, toPublicSummary(r))
	}
	return ListPublicRecipes200JSONResponse(out), nil
}

// GetPublicRecipe implements StrictServerInterface.
func (s *Server) GetPublicRecipe(ctx context.Context, req GetPublicRecipeRequestObject) (GetPublicRecipeResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	r, err := s.public.Get(ctx, hh, req.Id)
	if err != nil {
		if p, ok := publicProblem(ctx, err); ok {
			return GetPublicRecipedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
		}
		return nil, err
	}
	sum := toPublicSummary(r.PublicSummary)
	steps := make([]RecipeStep, 0, len(r.Steps))
	for _, st := range r.Steps {
		steps = append(steps, RecipeStep{Text: st.Text, Minutes: st.Minutes})
	}
	return GetPublicRecipe200JSONResponse(PublicRecipe{
		Id: sum.Id, Title: sum.Title, Subtitle: sum.Subtitle, Servings: sum.Servings, TotalMinutes: sum.TotalMinutes,
		Tags: sum.Tags, Author: sum.Author, PublishedAt: sum.PublishedAt, LineCount: sum.LineCount, Mine: sum.Mine,
		MyCopyId: sum.MyCopyId, SourceUrl: r.SourceURL, Ingredients: r.Ingredients, Steps: steps, Notes: r.Notes,
	}), nil
}

// GetRecipePublic implements StrictServerInterface.
func (s *Server) GetRecipePublic(ctx context.Context, req GetRecipePublicRequestObject) (GetRecipePublicResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	st, err := s.public.Status(ctx, hh, req.Id)
	if err != nil {
		if p, ok := ownRecipeProblem(ctx, err); ok {
			return GetRecipePublicdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
		}
		return nil, err
	}
	return GetRecipePublic200JSONResponse(toPublicStatus(st)), nil
}

// ownRecipeProblem is publicProblem for the household's own recipe.
func ownRecipeProblem(ctx context.Context, err error) (Problem, bool) {
	if errors.Is(err, recipes.ErrRecipeNotFound) {
		return problemCtx(ctx, http.StatusNotFound, CodeNotFound, "Recipe not found."), true
	}
	return publicProblem(ctx, err)
}

// PublishRecipe implements StrictServerInterface.
func (s *Server) PublishRecipe(ctx context.Context, req PublishRecipeRequestObject) (PublishRecipeResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	var user *uuid.UUID
	if p := identity.PrincipalFrom(ctx); p != nil {
		id := p.UserID
		user = &id
	}
	st, err := s.public.Publish(ctx, hh, user, req.Id)
	if err != nil {
		if p, ok := ownRecipeProblem(ctx, err); ok {
			return PublishRecipedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
		}
		return nil, err
	}
	return PublishRecipe200JSONResponse(toPublicStatus(st)), nil
}

// UnpublishRecipe implements StrictServerInterface.
func (s *Server) UnpublishRecipe(ctx context.Context, req UnpublishRecipeRequestObject) (UnpublishRecipeResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	st, err := s.public.Unpublish(ctx, hh, req.Id)
	if err != nil {
		if p, ok := ownRecipeProblem(ctx, err); ok {
			return UnpublishRecipedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
		}
		return nil, err
	}
	return UnpublishRecipe200JSONResponse(toPublicStatus(st)), nil
}
