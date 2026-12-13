package recipes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/recipes/lines"
)

// ErrNotPublishable means the recipe can't be made public: it is an unsaved
// idea or has no version yet.
var ErrNotPublishable = errors.New("recipe can't be made public")

// maxPublicList caps one public listing.
const maxPublicList = 100

// Public serves public recipes: recipes a household shares with every user.
// The listing reads the owner's current version live; copies are ordinary
// recipes (recipe.create with copiedFrom) and never change with the source.
type Public struct {
	Pool *pgxpool.Pool
}

// PublicSummary is one public recipe in a listing.
type PublicSummary struct {
	ID           uuid.UUID
	Title        string
	Subtitle     *string
	Servings     *int
	TotalMinutes *int
	Tags         []string
	Author       string
	PublishedAt  time.Time
	Lines        int
	// Mine: the caller's household owns it.
	Mine bool
	// MyCopy is the caller's household's live copy of it, if any.
	MyCopy *uuid.UUID
}

// PublicRecipe is a public recipe's content, without household data: raw
// ingredient lines (section headers included, no matches), steps, notes.
type PublicRecipe struct {
	PublicSummary
	SourceURL   *string
	Ingredients []string
	Steps       []Step
	Notes       *string
}

// PublicStatus is a household's own recipe's public state.
type PublicStatus struct {
	Published   bool
	PublishedAt *time.Time
	// Copies counts live copies in other households.
	Copies int
}

const publicSelect = `SELECT r.id, v.title, r.subtitle, v.servings, v.total_minutes, r.tags,
	coalesce(u.display_name, ''), p.published_at, jsonb_array_length(v.ingredients),
	r.household_id = $1,
	(SELECT c.id FROM recipe c WHERE c.household_id = $1 AND c.copied_from = r.id AND c.deleted_at IS NULL ORDER BY c.created_at LIMIT 1)`

const publicFrom = `
	FROM recipe_public p
	JOIN recipe r ON r.id = p.recipe_id AND r.deleted_at IS NULL
	JOIN recipe_version v ON v.id = r.current_version_id
	LEFT JOIN app_user u ON u.id = p.published_by`

func scanSummary(row pgx.Row, s *PublicSummary, extra ...any) error {
	return row.Scan(append([]any{
		&s.ID, &s.Title, &s.Subtitle, &s.Servings, &s.TotalMinutes, &s.Tags,
		&s.Author, &s.PublishedAt, &s.Lines, &s.Mine, &s.MyCopy,
	}, extra...)...)
}

// List returns public recipes, newest first, whose title or a tag matches q
// (all when q is blank).
func (p *Public) List(ctx context.Context, hh uuid.UUID, q string) ([]PublicSummary, error) {
	q = strings.TrimSpace(q)
	if len([]rune(q)) > 100 {
		q = string([]rune(q)[:100])
	}
	rows, err := p.Pool.Query(ctx, publicSelect+publicFrom+`
		WHERE $2 = '' OR immutable_unaccent(v.title) ILIKE '%' || immutable_unaccent($3) || '%'
		   OR lower($2) = ANY (r.tags)
		ORDER BY p.published_at DESC, r.id LIMIT $4`, hh, q, likeEscape(q), maxPublicList)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PublicSummary{}
	for rows.Next() {
		var s PublicSummary
		if err := scanSummary(rows, &s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// likeEscape escapes ILIKE wildcards in user text.
func likeEscape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// Get returns one public recipe, or ErrRecipeNotFound if it isn't public.
func (p *Public) Get(ctx context.Context, hh, id uuid.UUID) (PublicRecipe, error) {
	var (
		out             PublicRecipe
		ingRaw, stepRaw []byte
	)
	err := scanSummary(p.Pool.QueryRow(ctx, publicSelect+`, r.source_url, v.ingredients, v.steps, v.notes`+publicFrom+`
		WHERE p.recipe_id = $2`, hh, id), &out.PublicSummary, &out.SourceURL, &ingRaw, &stepRaw, &out.Notes)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, ErrRecipeNotFound
	}
	if err != nil {
		return out, err
	}
	var ls []lines.Line
	if err := json.Unmarshal(ingRaw, &ls); err != nil {
		return out, fmt.Errorf("recipe %s ingredients: %w", id, err)
	}
	if err := json.Unmarshal(stepRaw, &out.Steps); err != nil {
		return out, fmt.Errorf("recipe %s steps: %w", id, err)
	}
	if out.Steps == nil {
		out.Steps = []Step{}
	}
	out.Ingredients = rawText(ls)
	return out, nil
}

// rawText turns lines back into the raw lines recipe.create takes: a
// "Group:" header before each group, as the editor shows them.
func rawText(ls []lines.Line) []string {
	out := []string{}
	group := ""
	for _, l := range ls {
		if l.Group != group {
			group = l.Group
			if group != "" {
				out = append(out, group+":")
			}
		}
		out = append(out, l.Raw)
	}
	return out
}

// Status is the public state of the household's own recipe.
func (p *Public) Status(ctx context.Context, hh, id uuid.UUID) (PublicStatus, error) {
	return status(ctx, p.Pool, hh, id)
}

type querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func status(ctx context.Context, q querier, hh, id uuid.UUID) (PublicStatus, error) {
	var (
		s     PublicStatus
		owned bool
	)
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM recipe WHERE id = $2 AND household_id = $1 AND deleted_at IS NULL),
		(SELECT published_at FROM recipe_public WHERE recipe_id = $2 AND household_id = $1),
		(SELECT count(*) FROM recipe WHERE copied_from = $2 AND household_id <> $1 AND deleted_at IS NULL)`,
		hh, id).Scan(&owned, &s.PublishedAt, &s.Copies)
	if err != nil {
		return s, err
	}
	if !owned {
		return s, ErrRecipeNotFound
	}
	s.Published = s.PublishedAt != nil
	return s, nil
}

// Publish makes the household's saved recipe public (a no-op if it is).
func (p *Public) Publish(ctx context.Context, hh uuid.UUID, user *uuid.UUID, id uuid.UUID) (PublicStatus, error) {
	return p.change(ctx, hh, id, "recipe.publish", func(tx pgx.Tx) error {
		var saved, hasVersion bool
		err := tx.QueryRow(ctx, `SELECT saved, current_version_id IS NOT NULL FROM recipe
			WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, id, hh).Scan(&saved, &hasVersion)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrRecipeNotFound
		}
		if err != nil {
			return err
		}
		if !saved || !hasVersion {
			return ErrNotPublishable
		}
		tag, err := tx.Exec(ctx, `INSERT INTO recipe_public (recipe_id, household_id, published_by) VALUES ($1, $2, $3)
			ON CONFLICT (recipe_id) DO NOTHING`, id, hh, user)
		if err != nil || tag.RowsAffected() == 0 {
			return errUnchanged(err)
		}
		return nil
	})
}

// Unpublish takes the household's recipe out of the public listing. Copies stay.
func (p *Public) Unpublish(ctx context.Context, hh, id uuid.UUID) (PublicStatus, error) {
	return p.change(ctx, hh, id, "recipe.unpublish", func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM recipe_public WHERE recipe_id = $1 AND household_id = $2`, id, hh)
		if err != nil || tag.RowsAffected() == 0 {
			return errUnchanged(err)
		}
		return nil
	})
}

var errNoChange = errors.New("no change")

func errUnchanged(err error) error {
	if err != nil {
		return err
	}
	return errNoChange
}

// change runs fn in a transaction, audits it when it changed something, and
// returns the new status.
func (p *Public) change(ctx context.Context, hh, id uuid.UUID, action string, fn func(pgx.Tx) error) (PublicStatus, error) {
	tx, err := p.Pool.Begin(ctx)
	if err != nil {
		return PublicStatus{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := status(ctx, tx, hh, id); err != nil {
		return PublicStatus{}, err
	}
	switch err := fn(tx); {
	case errors.Is(err, errNoChange):
	case err != nil:
		return PublicStatus{}, err
	default:
		if err := audit.Record(ctx, tx, action, audit.Target{Type: "recipe", ID: id.String()}, nil, nil); err != nil {
			return PublicStatus{}, err
		}
	}
	s, err := status(ctx, tx, hh, id)
	if err != nil {
		return PublicStatus{}, err
	}
	return s, tx.Commit(ctx)
}
