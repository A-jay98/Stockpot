package discover

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

func notFound(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

// AdminSource is one source on Admin → Recipes.
type AdminSource struct {
	Name string
	// On: listed in discover.sources. Ready: it has its key.
	On, Ready bool
	Recipes   int
	// Converted recipes are in our format (see convert.go).
	Converted   int
	RefreshedAt *time.Time
	CheckedAt   *time.Time
	Error       *string
}

// AdminStatus is the Discover part of Admin → Recipes.
type AdminStatus struct {
	PerWeek int
	Sources []AdminSource
	// Offered, Saved and Dismissed count picks over all households.
	Offered, Saved, Dismissed int
	LastPickedAt              *time.Time
}

// AdminStatus gathers the page.
func (s *Service) AdminStatus(ctx context.Context) (AdminStatus, error) {
	st := AdminStatus{PerWeek: SettingPerWeek.Get(s.d.Settings), Sources: []AdminSource{}}
	on := splitSources(SettingSources.Get(s.d.Settings))
	for _, src := range s.d.Sources {
		a := AdminSource{Name: src.Name(), On: slices.Contains(on, src.Name()), Ready: src.Ready()}
		err := s.d.Pool.QueryRow(ctx, `SELECT refreshed_at, checked_at, error FROM discover_source WHERE source = $1`, a.Name).
			Scan(&a.RefreshedAt, &a.CheckedAt, &a.Error)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return st, err
		}
		if err := s.d.Pool.QueryRow(ctx, `SELECT count(*), count(converted_at) FROM discover_recipe WHERE source = $1`, a.Name).Scan(&a.Recipes, &a.Converted); err != nil {
			return st, err
		}
		st.Sources = append(st.Sources, a)
	}
	err := s.d.Pool.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE EXISTS (
			SELECT 1 FROM recipe r WHERE r.household_id = p.household_id AND r.source_url = d.page_url AND r.deleted_at IS NULL)),
			count(*) FILTER (WHERE p.dismissed_at IS NOT NULL), max(p.picked_at)
		FROM discover_pick p JOIN discover_recipe d ON d.id = p.recipe_id`).
		Scan(&st.Offered, &st.Saved, &st.Dismissed, &st.LastPickedAt)
	return st, err
}
