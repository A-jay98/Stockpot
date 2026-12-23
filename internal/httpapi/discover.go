package httpapi

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/recipes/discover"
)

// Discover serves recipes from free sources (/api/v1/discover*, /api/v1/admin/discover*).
type Discover interface {
	List(ctx context.Context, hh uuid.UUID) ([]discover.Pick, error)
	All(ctx context.Context, hh uuid.UUID) ([]discover.Item, error)
	Get(ctx context.Context, hh, id uuid.UUID) (discover.Detail, error)
	Dismiss(ctx context.Context, hh, id uuid.UUID) error
	AdminStatus(ctx context.Context) (discover.AdminStatus, error)
	RunNow(ctx context.Context) error
}

var _ Discover = (*discover.Service)(nil)

func discoverNotFound(ctx context.Context) Problem {
	return problemCtx(ctx, http.StatusNotFound, CodeNotFound, "This recipe isn't on Stockpot any more.")
}

func toDiscoverSummary(p discover.Pick) DiscoverSummary {
	var picked time.Time
	if p.PickedAt != nil {
		picked = *p.PickedAt
	}
	return DiscoverSummary{
		Id: p.ID, Source: p.Source, Title: p.Title, Category: p.Category, Area: p.Area, CoverBlob: p.Cover,
		PageUrl: p.PageURL, PickedAt: picked, Have: p.Have, Total: p.Total, Missing: orEmpty(p.Missing),
	}
}

func orEmpty(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// ListDiscover implements StrictServerInterface.
func (s *Server) ListDiscover(ctx context.Context, _ ListDiscoverRequestObject) (ListDiscoverResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	list, err := s.discover.List(ctx, hh)
	if err != nil {
		return nil, err
	}
	out := DiscoverList{Recipes: make([]DiscoverSummary, 0, len(list))}
	for _, p := range list {
		out.Recipes = append(out.Recipes, toDiscoverSummary(p))
	}
	return ListDiscover200JSONResponse(out), nil
}

// ListAllDiscover implements StrictServerInterface.
func (s *Server) ListAllDiscover(ctx context.Context, _ ListAllDiscoverRequestObject) (ListAllDiscoverResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	list, err := s.discover.All(ctx, hh)
	if err != nil {
		return nil, err
	}
	out := DiscoverCatalogue{Recipes: make([]DiscoverCatalogueItem, 0, len(list))}
	for _, it := range list {
		out.Recipes = append(out.Recipes, DiscoverCatalogueItem{
			Id: it.ID, Source: it.Source, Title: it.Title, Category: it.Category, Area: it.Area, CoverBlob: it.Cover,
			PageUrl: it.PageURL, Have: it.Have, Total: it.Total, Tags: orEmpty(it.Tags), Ingredients: orEmpty(it.Ingredients),
		})
	}
	return ListAllDiscover200JSONResponse(out), nil
}

// GetDiscoverRecipe implements StrictServerInterface.
func (s *Server) GetDiscoverRecipe(ctx context.Context, req GetDiscoverRecipeRequestObject) (GetDiscoverRecipeResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	d, err := s.discover.Get(ctx, hh, req.Id)
	if errors.Is(err, discover.ErrNotFound) {
		p := discoverNotFound(ctx)
		return GetDiscoverRecipedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if err != nil {
		return nil, err
	}
	steps := make([]RecipeStep, 0, len(d.Steps))
	for _, st := range d.Steps {
		steps = append(steps, RecipeStep{Text: st.Text, Minutes: st.Minutes})
	}
	ls := make([]RecipeLine, 0, len(d.Lines))
	for _, l := range d.Lines {
		ls = append(ls, RecipeLine{
			LineId: l.LineID, Raw: l.Raw, Qty: l.Qty, QtyMax: l.QtyMax, Unit: l.Unit, Name: l.Name, Note: l.Note,
			Optional: l.Optional, Staple: l.Staple, IngredientId: l.IngredientID, MatchConfidence: l.MatchConfidence,
		})
	}
	sum := toDiscoverSummary(d.Pick)
	return GetDiscoverRecipe200JSONResponse(DiscoverRecipe{
		Id: sum.Id, Source: sum.Source, Title: sum.Title, Category: sum.Category, Area: sum.Area, CoverBlob: sum.CoverBlob,
		PageUrl: sum.PageUrl, PickedAt: d.PickedAt, Have: sum.Have, Total: sum.Total, Missing: sum.Missing,
		OriginUrl: d.OriginURL, Tags: orEmpty(d.Tags), Ingredients: d.Ingredients, Lines: ls, Steps: steps,
		Servings: d.Servings, TotalMinutes: d.TotalMinutes,
	}), nil
}

// DismissDiscoverRecipe implements StrictServerInterface.
func (s *Server) DismissDiscoverRecipe(ctx context.Context, req DismissDiscoverRecipeRequestObject) (DismissDiscoverRecipeResponseObject, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	err = s.discover.Dismiss(ctx, hh, req.Id)
	if errors.Is(err, discover.ErrNotFound) {
		p := discoverNotFound(ctx)
		return DismissDiscoverRecipedefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if err != nil {
		return nil, err
	}
	return DismissDiscoverRecipe204Response{}, nil
}

// GetAdminDiscover implements StrictServerInterface.
func (s *Server) GetAdminDiscover(ctx context.Context, _ GetAdminDiscoverRequestObject) (GetAdminDiscoverResponseObject, error) {
	st, err := s.discover.AdminStatus(ctx)
	if err != nil {
		return nil, err
	}
	out := AdminDiscover{
		PerWeek: st.PerWeek, Offered: st.Offered, Saved: st.Saved, Dismissed: st.Dismissed, LastPickedAt: st.LastPickedAt,
		Sources: make([]AdminDiscoverSource, 0, len(st.Sources)),
	}
	for _, a := range st.Sources {
		out.Sources = append(out.Sources, AdminDiscoverSource{
			Name: a.Name, Enabled: a.On, Ready: a.Ready, Recipes: a.Recipes, Converted: a.Converted,
			RefreshedAt: a.RefreshedAt, CheckedAt: a.CheckedAt, Error: a.Error,
		})
	}
	return GetAdminDiscover200JSONResponse(out), nil
}

// RunAdminDiscover implements StrictServerInterface.
func (s *Server) RunAdminDiscover(ctx context.Context, _ RunAdminDiscoverRequestObject) (RunAdminDiscoverResponseObject, error) {
	if err := s.discover.RunNow(ctx); err != nil {
		return nil, err
	}
	return RunAdminDiscover202Response{}, nil
}
