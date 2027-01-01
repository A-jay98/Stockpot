package publicapi

import (
	"context"
	"regexp"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/text/unicode/norm"

	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/db/dbq"
)

// Which household product a name means, and what the household usually buys
// of it. These are the app's own rules (useAddToList and productNamed in
// web/src/features/shopping). testdata/matching.json runs on both sides;
// what lives in the React hook itself (defaults, duplicates) is mirrored by
// list_test.go, whose cases follow shopping.test.tsx, addStore.test.tsx and
// add/paste.test.ts.

type product struct {
	ID    uuid.UUID
	Name  string
	Brand *string
	// Ingredient is nil while the link is only a guess. The app asks before
	// it treats two items as the same; here a wrong guess would silently
	// drop what someone asked for.
	Ingredient *uuid.UUID
	Category   *uuid.UUID
}

// loadProducts lists the household's products in the order names are
// matched: brandless first, then the oldest.
func loadProducts(ctx context.Context, tx dbq.DBTX, hh uuid.UUID) ([]product, error) {
	rows, err := tx.Query(ctx, `SELECT id, name, brand,
			CASE WHEN match_source = 'user' OR match_confidence >= $2 THEN ingredient_id END, category_id
		FROM product WHERE household_id = $1 AND deleted_at IS NULL
		ORDER BY brand IS NOT NULL, created_at, id`, hh, resolve.AutoAccept)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[product])
}

// productNamed is the product a name means: the same name ignoring case, else
// a brandless one that differs only by accents or a plural. Nil: a new one.
func productNamed(products []product, name string) *product {
	exact := strings.ToLower(strings.TrimSpace(name))
	for i, p := range products {
		if strings.ToLower(strings.TrimSpace(p.Name)) == exact {
			return &products[i]
		}
	}
	key := sameName(name)
	if key == "" { // only symbols: nothing to compare
		return nil
	}
	for i, p := range products {
		if (p.Brand == nil || *p.Brand == "") && sameName(p.Name) == key {
			return &products[i]
		}
	}
	return nil
}

var (
	accents     = regexp.MustCompile(`[\x{0300}-\x{036f}]`)
	apostrophes = regexp.MustCompile(`['’]`)
	notWords    = regexp.MustCompile(`[^\p{L}\p{N}%]+`)
	pluralEnd   = regexp.MustCompile(`(es|s)$`)
)

// sameName is a name without case, accents, punctuation and plural endings.
func sameName(name string) string {
	s := accents.ReplaceAllString(norm.NFKD.String(name), "")
	s = apostrophes.ReplaceAllString(strings.ToLower(s), "")
	words := strings.Split(strings.Trim(notWords.ReplaceAllString(s, " "), " "), " ")
	for i, w := range words {
		if len([]rune(w)) > 3 {
			words[i] = pluralEnd.ReplaceAllString(w, "")
		}
	}
	return strings.Join(words, " ")
}

// habit is what the household usually buys of a product. Nil: unknown.
type habit struct {
	Store        *uuid.UUID
	Amount, Unit *string
}

// usual is the store it was bought at last (else its default one) with the
// usual amount there. A default unit set by hand wins over what was bought.
func usual(ctx context.Context, tx pgx.Tx, p *product) (habit, error) {
	var h habit
	_, err := one(tx.QueryRow(ctx, `
		SELECT coalesce(s.store_id, d.id),
			trim_scale(coalesce(CASE WHEN p.default_unit IS NULL OR s.typical_unit = p.default_unit THEN s.typical_qty END, p.default_qty))::text,
			coalesce(p.default_unit, s.typical_unit)
		FROM product p
		LEFT JOIN store d ON d.id = p.default_store_id AND d.deleted_at IS NULL
		LEFT JOIN LATERAL (
			SELECT x.store_id, x.typical_qty, x.typical_unit FROM product_stat x
			LEFT JOIN store st ON st.id = x.store_id
			WHERE x.product_id = p.id AND x.deleted_at IS NULL AND x.times_bought > 0
				AND (x.store_id IS NULL OR st.deleted_at IS NULL)
			ORDER BY x.store_id IS NULL, x.last_bought_at DESC NULLS LAST LIMIT 1
		) s ON true
		WHERE p.id = $1`, p.ID), &h.Store, &h.Amount, &h.Unit)
	return h, err
}

// resolved is a resolver that knows the answers for some names already.
// Looking one up compares it with every ingredient, too slow to do for fifty
// names under the household's lock.
type resolved struct {
	catalog.Resolver
	known map[string]*catalog.Match
}

func (r resolved) Resolve(ctx context.Context, q dbq.DBTX, hh uuid.UUID, name string, brand *string) (*catalog.Match, error) {
	if m, ok := r.known[name]; ok && brand == nil {
		return m, nil
	}
	return r.Resolver.Resolve(ctx, q, hh, name, brand)
}

// resolveNames looks up the names that are new to the household.
func (s *Service) resolveNames(ctx context.Context, hh uuid.UUID, names []string) (resolved, error) {
	r := resolved{s.Resolver, map[string]*catalog.Match{}}
	if len(names) == 0 {
		return r, nil
	}
	products, err := loadProducts(ctx, s.Pool, hh)
	if err != nil {
		return r, err
	}
	for _, n := range names {
		name, err := cleanName(n)
		if err != nil {
			return r, err
		}
		if _, ok := r.known[name]; ok || productNamed(products, name) != nil {
			continue
		}
		if r.known[name], err = s.Resolver.Resolve(ctx, s.Pool, hh, name, nil); err != nil {
			return r, err
		}
	}
	return r, nil
}

// newProduct is a product called name that doesn't exist yet, with the
// ingredient it will surely be linked to.
func (w writer) newProduct(ctx context.Context, tx pgx.Tx, name string) (product, error) {
	p := product{Name: name}
	m, err := w.names.Resolve(ctx, tx, w.household, name, nil)
	if err == nil && m != nil && m.Confidence >= resolve.AutoAccept {
		p.Ingredient = &m.IngredientID
	}
	return p, err
}

// create saves a product from newProduct.
func (w writer) create(ctx context.Context, tx pgx.Tx, products *[]product, p *product) error {
	var err error
	if p.ID, err = catalog.EnsureProduct(ctx, tx, w.names, w.household, p.Name, uuid.New()); err != nil {
		return err
	}
	*products = append(*products, *p)
	return nil
}

// ensureProduct is the product name means, created when it is new.
func (w writer) ensureProduct(ctx context.Context, tx pgx.Tx, products *[]product, name string) (product, error) {
	if p := productNamed(*products, name); p != nil {
		return *p, nil
	}
	p, err := w.newProduct(ctx, tx, name)
	if err != nil {
		return p, err
	}
	return p, w.create(ctx, tx, products, &p)
}
