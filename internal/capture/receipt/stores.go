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
	// Logo: the web app has the brand's full logo.
	Logo bool `json:"logo,omitempty"`
}

// StoreBrands mirrors web/src/features/stores/brands.ts; both are checked
// against testdata/store_brands.json.
var StoreBrands = []StoreBrand{
	{Brand: "Real Canadian Superstore", Names: []string{"real canadian superstore", "rcss"}, Whole: []string{"superstore"}, Logo: true},
	{Brand: "Costco", Names: []string{"costco", "costco wholesale"}, Logo: true},
	{Brand: "Walmart", Names: []string{"walmart", "wal mart"}, Logo: true},
	{Brand: "No Frills", Names: []string{"no frills", "nofrills"}},
	{Brand: "Loblaws", Names: []string{"loblaws", "loblaw"}},
	{Brand: "Sobeys", Names: []string{"sobeys"}, Logo: true},
	{Brand: "Metro", Names: []string{}, Whole: []string{"metro"}, Logo: true},
	{Brand: "Save-On-Foods", Names: []string{"save on foods"}, Logo: true},
	{Brand: "FreshCo", Names: []string{"freshco"}, Logo: true},
	{Brand: "Food Basics", Names: []string{"food basics"}},
	{Brand: "Safeway", Names: []string{"safeway"}, Logo: true},
	{Brand: "T&T", Names: []string{"t t", "t and t", "t t supermarket"}, Logo: true},
	{Brand: "Your Independent Grocer", Names: []string{"your independent grocer", "independent grocer", "yig"}},
	{Brand: "Zehrs", Names: []string{"zehrs", "zehrs markets"}, Logo: true},
	{Brand: "Fortinos", Names: []string{"fortinos"}, Logo: true},
	{Brand: "Valu-mart", Names: []string{"valu mart", "valumart"}},
	{Brand: "Atlantic Superstore", Names: []string{"atlantic superstore"}},
	{Brand: "Wholesale Club", Names: []string{"wholesale club"}},
	{Brand: "Provigo", Names: []string{"provigo"}},
	{Brand: "Maxi", Names: []string{}, Whole: []string{"maxi", "maxi cie"}},
	{Brand: "Super C", Names: []string{"super c"}},
	{Brand: "IGA", Names: []string{"iga extra"}, Whole: []string{"iga"}, Logo: true},
	{Brand: "Foodland", Names: []string{"foodland"}},
	{Brand: "Farm Boy", Names: []string{"farm boy", "farmboy"}},
	{Brand: "Longo's", Names: []string{"longos", "longo s"}},
	{Brand: "Adonis", Names: []string{"adonis"}},
	{Brand: "Thrifty Foods", Names: []string{"thrifty foods", "thriftys", "thrifty s"}},
	{Brand: "PriceSmart Foods", Names: []string{"pricesmart foods", "price smart foods"}},
	{Brand: "Urban Fare", Names: []string{"urban fare"}},
	{Brand: "Calgary Co-op", Names: []string{"calgary co op", "calgary coop"}, Logo: true},
	{Brand: "Co-op", Names: []string{"co op food", "coop food"}, Whole: []string{"co op", "coop"}},
	{Brand: "Giant Tiger", Names: []string{"giant tiger"}},
	{Brand: "Whole Foods", Names: []string{"whole foods", "wholefoods"}, Logo: true},
	{Brand: "H Mart", Names: []string{"h mart", "hmart"}, Logo: true},
	{Brand: "Galleria", Names: []string{"galleria supermarket"}, Whole: []string{"galleria"}},
	{Brand: "Nations Fresh Foods", Names: []string{"nations fresh foods", "nations fresh"}},
	{Brand: "Bulk Barn", Names: []string{"bulk barn", "bulkbarn"}, Logo: true},
	{Brand: "Amazon", Names: []string{"amazon", "amazon fresh"}, Logo: true},
	{Brand: "Instacart", Names: []string{"instacart"}},
	{Brand: "Shoppers Drug Mart", Names: []string{"shoppers drug mart", "shoppers"}, Logo: true},
	{Brand: "Pharmaprix", Names: []string{"pharmaprix"}},
	{Brand: "Rexall", Names: []string{"rexall"}},
	{Brand: "London Drugs", Names: []string{"london drugs"}, Logo: true},
	{Brand: "Jean Coutu", Names: []string{"jean coutu"}},
	{Brand: "Uniprix", Names: []string{"uniprix"}},
	{Brand: "Familiprix", Names: []string{"familiprix"}, Logo: true},
	{Brand: "Canadian Tire", Names: []string{"canadian tire"}, Logo: true},
	{Brand: "The Home Depot", Names: []string{"home depot", "the home depot"}, Logo: true},
	{Brand: "RONA", Names: []string{"rona", "rona plus"}},
	{Brand: "Home Hardware", Names: []string{"home hardware"}},
	{Brand: "Lowe's", Names: []string{"lowes", "lowe s"}, Logo: true},
	{Brand: "Princess Auto", Names: []string{"princess auto"}},
	{Brand: "IKEA", Names: []string{"ikea"}},
	{Brand: "Dollarama", Names: []string{"dollarama"}, Logo: true},
	{Brand: "Dollar Tree", Names: []string{"dollar tree"}, Logo: true},
	{Brand: "Winners", Names: []string{}, Whole: []string{"winners"}},
	{Brand: "HomeSense", Names: []string{"homesense", "home sense"}, Logo: true},
	{Brand: "Marshalls", Names: []string{"marshalls"}},
	{Brand: "Best Buy", Names: []string{"best buy", "bestbuy"}, Logo: true},
	{Brand: "Staples", Names: []string{"staples"}},
	{Brand: "Sport Chek", Names: []string{"sport chek", "sportchek"}, Logo: true},
	{Brand: "Mark's", Names: []string{"marks work wearhouse"}, Whole: []string{"marks", "mark s"}},
	{Brand: "Indigo", Names: []string{"indigo books", "chapters"}, Whole: []string{"indigo"}},
	{Brand: "Michaels", Names: []string{}, Whole: []string{"michaels"}},
	{Brand: "Pet Valu", Names: []string{"pet valu"}},
	{Brand: "PetSmart", Names: []string{"petsmart", "pet smart"}, Logo: true},
	{Brand: "LCBO", Names: []string{"lcbo"}, Logo: true},
	{Brand: "The Beer Store", Names: []string{"beer store", "the beer store"}},
	{Brand: "SAQ", Names: []string{"saq"}},
	{Brand: "BC Liquor", Names: []string{"bc liquor", "bc liquor store", "bc liquor stores"}},
	{Brand: "Target", Names: []string{"target"}},
	{Brand: "Sam's Club", Names: []string{"sams club", "sam s club"}},
	{Brand: "Trader Joe's", Names: []string{"trader joe", "trader joes", "trader joe s"}, Logo: true},
	{Brand: "Kroger", Names: []string{"kroger"}, Logo: true},
	{Brand: "Publix", Names: []string{"publix"}, Logo: true},
	{Brand: "Wegmans", Names: []string{"wegmans"}, Logo: true},
	{Brand: "Aldi", Names: []string{"aldi", "aldi sud", "aldi nord"}},
	{Brand: "Lidl", Names: []string{"lidl"}},
	{Brand: "Tesco", Names: []string{"tesco"}},
	{Brand: "Asda", Names: []string{"asda"}},
	{Brand: "Sainsbury's", Names: []string{"sainsburys", "sainsbury", "sainsbury s"}, Logo: true},
	{Brand: "Waitrose", Names: []string{"waitrose"}, Logo: true},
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

// HasBuiltInLogo reports a store name whose brand the app has a full logo
// for (web/src/features/stores/logos), so no logo needs looking for.
func HasBuiltInLogo(name string) bool {
	b := BrandOf(name)
	for _, x := range StoreBrands {
		if x.Brand == b {
			return x.Logo
		}
	}
	return false
}
