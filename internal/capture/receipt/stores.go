package receipt

import (
	"context"
	"strings"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/db/dbq"
)

// StoreBrand is a well-known store and the names it goes by, normalized.
// Whole names only match the whole store name ("Metro", not "Metrotown").
type StoreBrand struct {
	Brand string   `json:"brand"`
	Names []string `json:"names"`
	Whole []string `json:"whole,omitempty"`
}

// StoreBrands mirrors web/src/features/stores/brands.ts; both are checked
// against testdata/store_brands.json.
var StoreBrands = []StoreBrand{
	{Brand: "Costco", Names: []string{"costco", "costco wholesale"}},
	{Brand: "Walmart", Names: []string{"walmart", "wal mart"}},
	{Brand: "Target", Names: []string{"target"}},
	{Brand: "Sam's Club", Names: []string{"sams club", "sam s club"}},
	{Brand: "Whole Foods", Names: []string{"whole foods", "wholefoods"}},
	{Brand: "Trader Joe's", Names: []string{"trader joe", "trader joes", "trader joe s"}},
	{Brand: "Kroger", Names: []string{"kroger"}},
	{Brand: "Safeway", Names: []string{"safeway"}},
	{Brand: "Loblaws", Names: []string{"loblaws", "loblaw"}},
	{Brand: "No Frills", Names: []string{"no frills", "nofrills"}},
	{Brand: "Real Canadian Superstore", Names: []string{"real canadian superstore", "rcss"}, Whole: []string{"superstore"}},
	{Brand: "Sobeys", Names: []string{"sobeys"}},
	{Brand: "Save-On-Foods", Names: []string{"save on foods"}},
	{Brand: "FreshCo", Names: []string{"freshco"}},
	{Brand: "Metro", Names: []string{}, Whole: []string{"metro"}},
	{Brand: "Food Basics", Names: []string{"food basics"}},
	{Brand: "Farm Boy", Names: []string{"farm boy", "farmboy"}},
	{Brand: "Maxi", Names: []string{}, Whole: []string{"maxi"}},
	{Brand: "IGA", Names: []string{"iga extra"}, Whole: []string{"iga"}},
	{Brand: "T&T", Names: []string{"t t", "t and t", "t t supermarket"}},
	{Brand: "H Mart", Names: []string{"h mart", "hmart"}},
	{Brand: "Shoppers Drug Mart", Names: []string{"shoppers drug mart"}},
	{Brand: "Publix", Names: []string{"publix"}},
	{Brand: "Wegmans", Names: []string{"wegmans"}},
	{Brand: "Instacart", Names: []string{"instacart"}},
	{Brand: "IKEA", Names: []string{"ikea"}},
	{Brand: "Aldi", Names: []string{"aldi", "aldi sud", "aldi nord"}},
	{Brand: "Lidl", Names: []string{"lidl"}},
	{Brand: "Tesco", Names: []string{"tesco"}},
	{Brand: "Asda", Names: []string{"asda"}},
	{Brand: "Sainsbury's", Names: []string{"sainsburys", "sainsbury", "sainsbury s"}},
	{Brand: "Waitrose", Names: []string{"waitrose"}},
	{Brand: "Iceland", Names: []string{}, Whole: []string{"iceland", "iceland foods"}},
	{Brand: "Carrefour", Names: []string{"carrefour"}},
	{Brand: "Auchan", Names: []string{"auchan"}},
	{Brand: "REWE", Names: []string{"rewe"}},
	{Brand: "EDEKA", Names: []string{"edeka"}},
	{Brand: "Kaufland", Names: []string{"kaufland"}},
	{Brand: "Penny", Names: []string{}, Whole: []string{"penny", "penny markt"}},
	{Brand: "Albert Heijn", Names: []string{"albert heijn"}},
}

// storeWords is brands.ts' words(): accents and apostrophes dropped, every
// other run of non-alphanumerics one space.
func storeWords(s string) string {
	s = strings.NewReplacer("'", "", "’", "").Replace(s)
	n := resolve.Normalize(s)
	var b strings.Builder
	space := true
	for _, r := range n {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			space = false
		} else if !space {
			b.WriteByte(' ')
			space = true
		}
	}
	return strings.TrimSpace(b.String())
}

func padded(s string) string { return " " + storeWords(s) + " " }

// BrandOf is the well-known brand a store name is, or "".
func BrandOf(name string) string {
	n := padded(name)
	for _, b := range StoreBrands {
		for _, x := range b.Names {
			if strings.Contains(n, padded(x)) {
				return b.Brand
			}
		}
		for _, x := range b.Whole {
			if n == padded(x) {
				return b.Brand
			}
		}
	}
	return ""
}

// brandIn finds a brand named anywhere in a receipt's header text, where the
// brand's whole-name aliases count too ("METRO" on a line of its own, or
// "METRO PLUS #123").
func brandIn(header []string) string {
	for _, line := range header {
		if b := BrandOf(line); b != "" {
			return b
		}
		n := padded(line)
		for _, b := range StoreBrands {
			for _, x := range b.Whole {
				if strings.HasPrefix(n, padded(x)) {
					return b.Brand
				}
			}
		}
	}
	return ""
}

// householdStore is the household's store the printed name is: the one of
// the same brand (the most used one when there are several), else one whose
// name the printed text contains.
func householdStore(ctx context.Context, q dbq.DBTX, hh uuid.UUID, printed string) (*uuid.UUID, error) {
	if strings.TrimSpace(printed) == "" {
		return nil, nil
	}
	rows, err := q.Query(ctx, `SELECT s.id, s.name FROM store s
		LEFT JOIN (SELECT store_id, count(*) AS n FROM purchase WHERE household_id = $1 GROUP BY store_id) p ON p.store_id = s.id
		WHERE s.household_id = $1 AND s.deleted_at IS NULL ORDER BY coalesce(p.n, 0) DESC, s.sort, s.created_at`, hh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type store struct {
		id   uuid.UUID
		name string
	}
	var stores []store
	for rows.Next() {
		var s store
		if err := rows.Scan(&s.id, &s.name); err != nil {
			return nil, err
		}
		stores = append(stores, s)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	brand := BrandOf(printed)
	if brand == "" {
		brand = brandIn([]string{printed})
	}
	if brand != "" {
		for _, s := range stores {
			if BrandOf(s.name) == brand {
				return &s.id, nil
			}
		}
	}
	p := padded(printed)
	for _, s := range stores {
		if w := storeWords(s.name); w != "" && strings.Contains(p, " "+w+" ") {
			return &s.id, nil
		}
	}
	return nil, nil
}
