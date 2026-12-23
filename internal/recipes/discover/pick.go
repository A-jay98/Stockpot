package discover

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/recipes"
	"github.com/a-jay98/stockpot/internal/recipes/lines"
)

// Scoring: a recipe's share of ingredients in the kitchen (0 to 1), nudged
// by these.
const (
	soonBonus    = 0.1 // per ingredient that goes off within soonDays, up to maxSoon
	maxSoon      = 3
	soonDays     = 3
	repeatMalus  = 0.25 // same category or cuisine as another pick of the week
	extraMalus   = 0.6  // a dessert, side or starter: mostly offer meals
	jitter       = 0.1  // so equal kitchens don't always see the same recipes
	sameTitle    = 0.6  // word overlap at which two titles are the same dish
	maxMissNames = 20
)

var extras = map[string]bool{"Dessert": true, "Side": true, "Starter": true}

// kitchen is what a household has.
type kitchen struct {
	// have: every ingredient a line could ask for and find, with its soonest
	// expiry. Stock counts as itself and everything it is a kind of.
	have    map[uuid.UUID]*time.Time
	staples map[uuid.UUID]bool
}

func loadKitchen(ctx context.Context, tx pgx.Tx, hh uuid.UUID) (kitchen, error) {
	k := kitchen{have: map[uuid.UUID]*time.Time{}}
	var err error
	if k.staples, err = recipes.StapleIngredients(ctx, tx, hh); err != nil {
		return k, err
	}
	rows, err := tx.Query(ctx, `WITH RECURSIVE up AS (
			SELECT ing.id, s.expires_on FROM stock_item s
			JOIN product p ON p.id = s.product_id AND p.deleted_at IS NULL
			CROSS JOIN LATERAL unnest(array_prepend(p.ingredient_id, p.extra_ingredient_ids)) AS ing(id)
			WHERE s.household_id = $1 AND s.deleted_at IS NULL AND ing.id IS NOT NULL
			  AND (s.quantity IS NULL OR s.quantity > 0) AND (s.amount_kind <> 'portions' OR s.portions > 0)
			UNION
			SELECT i.parent_id, up.expires_on FROM up JOIN ingredient i ON i.id = up.id WHERE i.parent_id IS NOT NULL
		) SELECT id, min(expires_on) FROM up GROUP BY id`, hh)
	if err != nil {
		return k, err
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		var exp *time.Time
		if err := rows.Scan(&id, &exp); err != nil {
			return k, err
		}
		k.have[id] = exp
	}
	return k, rows.Err()
}

// fit is how a recipe stands in a kitchen. Optional lines and staples don't
// count; the same ingredient twice counts once.
type fit struct {
	Have, Total, Soon int
	Missing           []string
}

func (k kitchen) fit(ls []Line, now time.Time) fit {
	var f fit
	seen := map[string]bool{}
	for _, l := range ls {
		key := l.Name
		id := l.match()
		if id != nil { // "Egg" and "Eggs"
			key = id.String()
		}
		if seen[key] || lines.Parse(l.Raw).Optional || (id != nil && k.staples[*id]) {
			continue
		}
		seen[key] = true
		f.Total++
		if id != nil {
			if exp, ok := k.have[*id]; ok {
				f.Have++
				if exp != nil && exp.Before(now.AddDate(0, 0, soonDays)) {
					f.Soon++
				}
				continue
			}
		}
		if len(f.Missing) < maxMissNames {
			f.Missing = append(f.Missing, l.Name)
		}
	}
	return f
}

// parsed gives ls in the form recipe versions store.
func (k kitchen) parsed(recipe uuid.UUID, ls []Line) []lines.Line {
	out := make([]lines.Line, 0, len(ls))
	for i, l := range ls {
		p := lines.Parse(l.Raw)
		out = append(out, lines.Line{
			LineID: uuid.NewSHA1(recipe, []byte(strconv.Itoa(i))), Raw: l.Raw,
			Qty: p.Qty, QtyMax: p.QtyMax, Unit: p.Unit, Name: p.Name, Note: p.Note, Optional: p.Optional,
			Staple:       l.IngredientID != nil && k.staples[*l.IngredientID],
			IngredientID: l.IngredientID, MatchConfidence: l.Confidence,
		})
	}
	return out
}

// share of the ingredients that is in the kitchen, 0 to 1.
func (f fit) share() float64 { return float64(f.Have) / float64(max(f.Total, 1)) }

type candidate struct {
	id             uuid.UUID
	title          string
	category, area string
	score          float64
}

// pick offers hh up to n recipes it hasn't been offered and doesn't have,
// best fit first, and returns how many.
func (s *Service) pick(ctx context.Context, hh uuid.UUID, sources []string, n int) (int, error) {
	picked := 0
	err := pgx.BeginFunc(ctx, s.d.Pool, func(tx pgx.Tx) error {
		k, err := loadKitchen(ctx, tx, hh)
		if err != nil {
			return err
		}
		known, err := knownTitles(ctx, tx, hh)
		if err != nil {
			return err
		}
		cands, err := s.candidates(ctx, tx, hh, sources, k)
		if err != nil {
			return err
		}
		for picked < n {
			best := -1
			for i, c := range cands {
				if best < 0 || c.score > cands[best].score {
					best = i
				}
			}
			if best < 0 {
				break
			}
			c := cands[best]
			cands = slices.Delete(cands, best, best+1)
			words := titleWords(c.title)
			if slices.ContainsFunc(known, func(t map[string]bool) bool { return overlap(words, t) >= sameTitle }) {
				continue
			}
			if _, err := tx.Exec(ctx, `INSERT INTO discover_pick (household_id, recipe_id, picked_at) VALUES ($1, $2, $3)
				ON CONFLICT DO NOTHING`, hh, c.id, s.d.Now()); err != nil {
				return err
			}
			picked++
			known = append(known, words)
			for i := range cands {
				if (c.category != "" && cands[i].category == c.category) || (c.area != "" && cands[i].area == c.area) {
					cands[i].score -= repeatMalus
				}
			}
		}
		return nil
	})
	return picked, err
}

// candidates scores the recipes hh wasn't offered yet and hasn't imported.
func (s *Service) candidates(ctx context.Context, tx pgx.Tx, hh uuid.UUID, sources []string, k kitchen) ([]candidate, error) {
	rows, err := tx.Query(ctx, `SELECT d.id, d.title, d.category, d.area, coalesce(d.conv_lines, d.lines) FROM discover_recipe d
		WHERE d.source = ANY ($2)
		  AND NOT EXISTS (SELECT 1 FROM discover_pick p WHERE p.household_id = $1 AND p.recipe_id = d.id)
		  AND NOT EXISTS (SELECT 1 FROM recipe r WHERE r.household_id = $1 AND r.source_url IN (d.page_url, d.origin_url))
		ORDER BY d.id`, hh, sources)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []candidate
	for rows.Next() {
		var c candidate
		var raw []byte
		if err := rows.Scan(&c.id, &c.title, &c.category, &c.area, &raw); err != nil {
			return nil, err
		}
		var ls []Line
		if err := json.Unmarshal(raw, &ls); err != nil {
			return nil, fmt.Errorf("discover recipe %s lines: %w", c.id, err)
		}
		f := k.fit(ls, s.d.Now())
		c.score = f.share() + soonBonus*float64(min(f.Soon, maxSoon)) + jitter*rand.Float64() //nolint:gosec // variety, not security
		if extras[c.category] {
			c.score -= extraMalus
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// knownTitles are the titles hh has (saved, deleted or unsaved ideas) or was
// offered, as word sets.
func knownTitles(ctx context.Context, tx pgx.Tx, hh uuid.UUID) ([]map[string]bool, error) {
	rows, err := tx.Query(ctx, `SELECT title FROM recipe WHERE household_id = $1
		UNION SELECT d.title FROM discover_pick p JOIN discover_recipe d ON d.id = p.recipe_id WHERE p.household_id = $1`, hh)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (map[string]bool, error) {
		var t string
		err := r.Scan(&t)
		return titleWords(t), err
	})
}

// fillers don't tell dishes apart.
var fillers = map[string]bool{"a": true, "and": true, "the": true, "with": true, "of": true, "in": true, "recipe": true, "easy": true, "best": true}

func titleWords(t string) map[string]bool {
	out := map[string]bool{}
	start := 0
	norm := catalog.Normalize(t) + " "
	for i, r := range norm {
		if r == ' ' {
			if w := norm[start:i]; w != "" && !fillers[w] {
				out[w] = true
			}
			start = i + 1
		}
	}
	return out
}

// overlap is the share of words two titles have in common.
func overlap(a, b map[string]bool) float64 {
	common := 0
	for w := range a {
		if b[w] {
			common++
		}
	}
	return float64(common) / float64(max(len(a)+len(b)-common, 1))
}

// Pick is a source's recipe as a household sees it.
type Pick struct {
	ID       uuid.UUID
	Source   string
	Title    string
	Category string
	Area     string
	Cover    *string
	PageURL  string
	// PickedAt is set while the recipe is offered to the household.
	PickedAt *time.Time
	fit
}

// Detail is a recipe with its content.
type Detail struct {
	Pick
	Tags []string
	// Servings and TotalMinutes are estimates, set once converted.
	Servings, TotalMinutes *int
	Ingredients            []string
	// Lines are Ingredients parsed and matched, as a saved recipe has them.
	Lines     []lines.Line
	Steps     []recipes.Step
	OriginURL *string
}

const recipeSelect = `SELECT d.id, d.source, d.title, d.category, d.area, d.cover_blob,
	d.page_url, p.picked_at, coalesce(d.conv_lines, d.lines), d.tags, coalesce(d.conv_steps, d.steps), d.origin_url,
	d.servings, d.total_minutes
	FROM discover_recipe d
	LEFT JOIN discover_pick p ON p.recipe_id = d.id AND p.household_id = $1 AND p.dismissed_at IS NULL`

func (s *Service) scan(row pgx.Row, k kitchen) (Detail, error) {
	var (
		d              Detail
		rawLs, rawStep []byte
		ls             []Line
	)
	if err := row.Scan(&d.ID, &d.Source, &d.Title, &d.Category, &d.Area, &d.Cover, &d.PageURL, &d.PickedAt,
		&rawLs, &d.Tags, &rawStep, &d.OriginURL, &d.Servings, &d.TotalMinutes); err != nil {
		return d, err
	}
	if err := json.Unmarshal(rawLs, &ls); err != nil {
		return d, fmt.Errorf("discover recipe %s lines: %w", d.ID, err)
	}
	if err := json.Unmarshal(rawStep, &d.Steps); err != nil {
		return d, fmt.Errorf("discover recipe %s steps: %w", d.ID, err)
	}
	d.Ingredients = Recipe{Lines: ls}.raws()
	d.Lines = k.parsed(d.ID, ls)
	d.fit = k.fit(ls, s.d.Now())
	return d, nil
}

// List is what hh was offered and hasn't dismissed: newest week first, best
// fit for the kitchen as it is now first within a week.
func (s *Service) List(ctx context.Context, hh uuid.UUID) ([]Pick, error) {
	out := []Pick{}
	err := pgx.BeginTxFunc(ctx, s.d.Pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		k, err := loadKitchen(ctx, tx, hh)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, recipeSelect+` WHERE p.picked_at IS NOT NULL ORDER BY p.picked_at DESC, d.id LIMIT $2`, hh, maxList)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			d, err := s.scan(rows, k)
			if err != nil {
				return err
			}
			out = append(out, d.Pick)
		}
		return rows.Err()
	})
	slices.SortStableFunc(out, func(a, b Pick) int {
		return cmp.Or(b.PickedAt.Compare(*a.PickedAt), cmp.Compare(b.share(), a.share()))
	})
	return out, err
}

// Get is one recipe, offered to hh or not.
func (s *Service) Get(ctx context.Context, hh, id uuid.UUID) (Detail, error) {
	var d Detail
	err := pgx.BeginTxFunc(ctx, s.d.Pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		k, err := loadKitchen(ctx, tx, hh)
		if err != nil {
			return err
		}
		d, err = s.scan(tx.QueryRow(ctx, recipeSelect+` WHERE d.id = $2`, hh, id), k)
		return err
	})
	return d, notFound(err)
}

// Item is a recipe in the catalogue: enough to list, search and sort it.
type Item struct {
	Pick
	Tags []string
	// Ingredients are names, without amounts.
	Ingredients []string
}

// All is every recipe of the sources that are on, by title.
func (s *Service) All(ctx context.Context, hh uuid.UUID) ([]Item, error) {
	active := s.active()
	names := make([]string, 0, len(active))
	for _, src := range active {
		names = append(names, src.Name())
	}
	out := []Item{}
	err := pgx.BeginTxFunc(ctx, s.d.Pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		k, err := loadKitchen(ctx, tx, hh)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT id, source, title, category, area, cover_blob, page_url, tags, coalesce(conv_lines, lines)
			FROM discover_recipe WHERE source = ANY ($1) ORDER BY lower(title), id`, names)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var it Item
			var raw []byte
			if err := rows.Scan(&it.ID, &it.Source, &it.Title, &it.Category, &it.Area, &it.Cover, &it.PageURL, &it.Tags, &raw); err != nil {
				return err
			}
			var ls []Line
			if err := json.Unmarshal(raw, &ls); err != nil {
				return fmt.Errorf("discover recipe %s lines: %w", it.ID, err)
			}
			it.fit = k.fit(ls, s.d.Now())
			for _, l := range ls {
				if !slices.Contains(it.Ingredients, l.Name) {
					it.Ingredients = append(it.Ingredients, l.Name)
				}
			}
			out = append(out, it)
		}
		return rows.Err()
	})
	return out, err
}

// Dismiss takes a recipe out of hh's list for good.
func (s *Service) Dismiss(ctx context.Context, hh, id uuid.UUID) error {
	tag, err := s.d.Pool.Exec(ctx, `UPDATE discover_pick SET dismissed_at = coalesce(dismissed_at, $3)
		WHERE household_id = $1 AND recipe_id = $2`, hh, id, s.d.Now())
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return err
}
