package receipt

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
)

// Match sources (capture_line.match_source).
const (
	SourceMemory = "memory"
	SourceRule   = "rule"
	SourceLLM    = "llm"
	SourceNone   = "none"
)

// Matched is a read line matched to the household's catalog: what becomes a
// capture_line.
type Matched struct {
	Line
	Name       *string
	Product    *uuid.UUID
	Ingredient *uuid.UUID
	Source     string
	Confidence *float32
	Location   *uuid.UUID
	// Split is the stored split: a suggestion for big meat and fish packs.
	Split []byte
	State string
}

// Line states, as capture uses them.
const (
	stateProposed = "proposed"
	stateNeedsYou = "needs_you"
	stateSkipped  = "skipped"
)

// nameMatch is how sure a whole-name match of a household product is.
const nameMatch = 0.95

// SplitPortionKg is the portion size a big pack's split suggestion aims for.
const SplitPortionKg = 0.5

// matcher matches the lines of one receipt (architecture-m3 §6.2).
type matcher struct {
	tx    pgx.Tx
	res   catalog.Resolver
	hh    uuid.UUID
	store *uuid.UUID
	// locs is the household's first location of each kind.
	locs map[string]uuid.UUID
}

func newMatcher(ctx context.Context, tx pgx.Tx, res catalog.Resolver, hh uuid.UUID, store *uuid.UUID) (*matcher, error) {
	m := &matcher{tx: tx, res: res, hh: hh, store: store, locs: map[string]uuid.UUID{}}
	rows, err := tx.Query(ctx, `SELECT kind, id FROM location WHERE household_id = $1 AND deleted_at IS NULL ORDER BY sort, created_at`, hh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var kind string
		var id uuid.UUID
		if err := rows.Scan(&kind, &id); err != nil {
			return nil, err
		}
		if _, ok := m.locs[kind]; !ok {
			m.locs[kind] = id
		}
	}
	return m, rows.Err()
}

// product is what the matcher needs of a household product.
type product struct {
	Name       string
	Ingredient *uuid.UUID
	LocKind    *string
	Category   *string // slug of its (or its ingredient's) category
}

func (m *matcher) product(ctx context.Context, id uuid.UUID) (product, error) {
	var p product
	err := m.tx.QueryRow(ctx, `SELECT p.name, p.ingredient_id, p.default_location_kind, coalesce(c.slug, ic.slug)
		FROM product p LEFT JOIN category c ON c.id = p.category_id
		LEFT JOIN ingredient i ON i.id = p.ingredient_id LEFT JOIN category ic ON ic.id = i.category_id
		WHERE p.id = $1`, id).Scan(&p.Name, &p.Ingredient, &p.LocKind, &p.Category)
	return p, err
}

// match matches one line. viaLLM: the line's name came from an LLM, so a
// match through it is "guessed by AI".
func (m *matcher) match(ctx context.Context, l Line, viaLLM bool) (Matched, error) {
	out := Matched{Line: l, Source: SourceNone, State: stateProposed}
	if l.Kind == KindNotFood {
		out.State = stateSkipped
		return out, nil
	}
	if name := strings.TrimSpace(l.Name); name != "" {
		out.Name = &name
	}
	exp := Expand(l.Raw)
	if out.Qty == "" && exp.Qty != "" {
		out.Qty, out.Unit = exp.Qty, exp.Unit
	}

	// a. Memory: what this line was the last times.
	if id, err := m.alias(ctx, AliasKey(l.Raw)); err != nil {
		return out, err
	} else if id != nil {
		p, err := m.product(ctx, *id)
		if err != nil {
			return out, err
		}
		out.Product, out.Ingredient, out.Source, out.Confidence = id, p.Ingredient, SourceMemory, ptr(float32(1))
		out.Kind = KindFood
		m.place(&out, p.LocKind, "", p.Category)
		return out, nil
	}

	// b. The names to try: the reader's, then the dictionary's.
	type cand struct {
		name string
		llm  bool
	}
	var cands []cand
	if out.Name != nil {
		cands = append(cands, cand{*out.Name, viaLLM})
	}
	if exp.Name != "" && (out.Name == nil || !strings.EqualFold(exp.Name, *out.Name)) {
		cands = append(cands, cand{exp.Name, false})
	}
	var brand *string
	if exp.Brand != "" {
		brand = &exp.Brand
	}
	source := func(c cand) string {
		if c.llm {
			return SourceLLM
		}
		return SourceRule
	}

	// c. A household product of that name, then the resolver's ingredient.
	for _, c := range cands {
		id, err := m.byName(ctx, c.name, exp.Brand)
		if err != nil {
			return out, err
		}
		if id != nil {
			p, err := m.product(ctx, *id)
			if err != nil {
				return out, err
			}
			out.Product, out.Ingredient, out.Source, out.Confidence = id, p.Ingredient, source(c), ptr(float32(nameMatch))
			out.Kind = KindFood
			m.place(&out, p.LocKind, "", p.Category)
			return out, nil
		}
	}
	for _, c := range cands {
		r, err := m.res.Resolve(ctx, m.tx, m.hh, c.name, brand)
		if err != nil {
			return out, err
		}
		if r == nil {
			continue
		}
		out.Ingredient, out.Source, out.Confidence = &r.IngredientID, source(c), ptr(r.Confidence)
		if out.Name == nil {
			out.Name = &c.name
		}
		id, err := m.byIngredient(ctx, r.IngredientID, exp.Brand)
		if err != nil {
			return out, err
		}
		cat := ptr(r.CategorySlug)
		var kind *string
		if id != nil {
			p, err := m.product(ctx, *id)
			if err != nil {
				return out, err
			}
			out.Product, kind = id, p.LocKind
			if p.Category != nil {
				cat = p.Category
			}
		}
		if r.Confidence < resolve.AutoAccept {
			out.State = stateNeedsYou
		}
		if out.Kind == KindUnclear && r.Confidence >= resolve.AutoAccept {
			out.Kind = KindFood
		}
		m.place(&out, kind, r.LocationHint, cat)
		return out, nil
	}

	// Nothing matched: an AI-read name is a new product to check; a name the
	// rules made up from abbreviations isn't trusted, so the user names it.
	out.State = stateNeedsYou
	if out.Name != nil && viaLLM {
		out.Source = SourceLLM
	} else {
		out.Name = nil
	}
	return out, nil
}

// place sets where the line goes and, for a big meat or fish pack, the
// split suggestion: the product's usual kind of place, else the name's hint
// ("frozen"), else frozen-category food in the freezer. Lines left without a
// place get commit's fallback.
func (m *matcher) place(out *Matched, kind *string, hint string, category *string) {
	k := ""
	switch {
	case kind != nil && *kind != "":
		k = *kind
	case hint != "":
		k = hint
	case category != nil && *category == "frozen":
		k = "freezer"
	}
	if id, ok := m.locs[k]; ok && k != "" {
		out.Location = &id
	}
	if category == nil || (*category != "meat" && *category != "seafood") {
		return
	}
	kg := massKg(out.Qty, out.Unit) * float64(max(out.Count, 1))
	if kg < 1 {
		return
	}
	freezer, ok := m.locs["freezer"]
	if !ok {
		return
	}
	parts := min(max(int(math.Round(kg/SplitPortionKg)), 2), 50)
	out.Split, _ = json.Marshal(map[string]any{"parts": 1, "location_id": freezer, "suggested": parts})
}

// massKg is qty in kilograms, 0 when it isn't a mass.
func massKg(qty, unit string) float64 {
	q, err := strconv.ParseFloat(qty, 64)
	if err != nil {
		return 0
	}
	switch unit {
	case "kg":
		return q
	case "g":
		return q / 1000
	case "lb":
		return q * 0.45359237
	case "oz":
		return q * 0.028349523
	}
	return 0
}

func (m *matcher) alias(ctx context.Context, key string) (*uuid.UUID, error) {
	if key == "" {
		return nil, nil
	}
	var id uuid.UUID
	err := m.tx.QueryRow(ctx, `SELECT a.product_id FROM receipt_alias a
		JOIN product p ON p.id = a.product_id AND p.deleted_at IS NULL
		WHERE a.household_id = $1 AND a.key = $2 AND (a.store_id IS NULL OR a.store_id = $3)
		ORDER BY a.store_id IS NULL, a.hits DESC, a.last_used_at DESC LIMIT 1`, m.hh, key, m.store).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &id, err
}

func (m *matcher) byName(ctx context.Context, name, brand string) (*uuid.UUID, error) {
	var id uuid.UUID
	err := m.tx.QueryRow(ctx, `SELECT id FROM product
		WHERE household_id = $1 AND deleted_at IS NULL AND lower(name) = lower($2)
		ORDER BY lower(coalesce(brand, '')) = lower($3) DESC, brand IS NULL DESC, created_at LIMIT 1`, m.hh, name, brand).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &id, err
}

// byIngredient is the household product of that ingredient: the same brand
// first, then the one bought most.
func (m *matcher) byIngredient(ctx context.Context, ingredient uuid.UUID, brand string) (*uuid.UUID, error) {
	var id uuid.UUID
	err := m.tx.QueryRow(ctx, `SELECT p.id FROM product p
		LEFT JOIN (SELECT product_id, sum(times_bought) AS n FROM product_stat WHERE household_id = $1 AND deleted_at IS NULL GROUP BY product_id) s
			ON s.product_id = p.id
		WHERE p.household_id = $1 AND p.deleted_at IS NULL AND p.ingredient_id = $2
		ORDER BY lower(coalesce(p.brand, '')) = lower($3) DESC, coalesce(s.n, 0) DESC, p.created_at LIMIT 1`, m.hh, ingredient, brand).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &id, err
}

// AliasKey is the memory key of a printed line: normalized, without item
// codes, prices or tax flags, so "06038318640 PC BLK BEANS 540ML 1.99 HMRJ"
// and "PC BLK BEANS 540ML" are the same line.
func AliasKey(raw string) string {
	toks := strings.Fields(raw)
	for len(toks) > 0 {
		last := toks[len(toks)-1]
		if priceTok.MatchString(last) || (len(toks) > 1 && taxFlag.MatchString(last) && priceTok.MatchString(toks[len(toks)-2])) {
			toks = toks[:len(toks)-1]
			continue
		}
		break
	}
	var keep []string
	for _, t := range toks {
		if codeTok.MatchString(t) {
			continue
		}
		keep = append(keep, t)
	}
	return clip(catalog.Normalize(strings.Join(keep, " ")), 200)
}

// LearnReceiptLine remembers that a printed line is product, for the store
// and for any store (capture.AliasLearner; commit calls it for every
// receipt line it adds).
func (s *Service) LearnReceiptLine(ctx context.Context, tx pgx.Tx, hh uuid.UUID, store *uuid.UUID, raw string, product uuid.UUID) error {
	key := AliasKey(raw)
	if key == "" {
		return nil
	}
	stores := []*uuid.UUID{nil}
	if store != nil {
		stores = append(stores, store)
	}
	for _, st := range stores {
		if _, err := tx.Exec(ctx, `INSERT INTO receipt_alias (household_id, store_id, key, product_id) VALUES ($1, $2, $3, $4)
			ON CONFLICT (household_id, coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), key) DO UPDATE
			SET hits = CASE WHEN receipt_alias.product_id = EXCLUDED.product_id THEN receipt_alias.hits + 1 ELSE 1 END,
				product_id = EXCLUDED.product_id, last_used_at = now()`, hh, st, key, product); err != nil {
			return err
		}
	}
	return nil
}
