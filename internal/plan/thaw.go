package plan

import (
	"slices"
	"strings"

	"golang.org/x/text/unicode/norm"
)

// The thaw rule (architecture-meal-planning §5). web/src/features/plan/logic/thaw.ts
// mirrors it; both run testdata/thaw.json.

// ThawEntry is a planned slot with its lines resolved: a recipe's required,
// non-staple lines, or a light meal's key items not marked to buy.
type ThawEntry struct {
	Kind     string
	NoteKind string
	Title    string
	Date     string // YYYY-MM-DD
	Cooked   bool
	Lines    []ThawWant
}

// ThawWant is what a line asks for. Empty ids are unknown.
type ThawWant struct {
	Name         string
	IngredientID string
	ProductID    string
}

// ThawIngredient is an ingredient's place in "is a kind of" and its category.
type ThawIngredient struct {
	ParentID   string
	CategoryID string
}

// ThawProduct is the part of a product the rule reads.
type ThawProduct struct {
	Name         string
	IngredientID string   // the primary one
	ExtraIDs     []string // other ingredients it also is
	CategoryID   string
	Leftover     bool
}

// ThawStock is one stock item that is not used up.
type ThawStock struct {
	ProductID string
	Frozen    bool
	ExpiresOn string // YYYY-MM-DD, empty when it has none
}

// ThawKitchen is what a household has.
type ThawKitchen struct {
	Ingredients map[string]ThawIngredient
	Products    map[string]ThawProduct
	Categories  map[string]string // id → slug
	Stock       []ThawStock
}

// Thaw lists what must come out of the freezer for e, by name; none means
// nothing has to.
func Thaw(k ThawKitchen, e ThawEntry) []string {
	if e.Kind == kindNote {
		if e.NoteKind == noteFreezer {
			return []string{e.Title}
		}
		return nil
	}
	if e.Cooked {
		return nil
	}
	var out []string
	for _, l := range e.Lines {
		if k.mustThaw(l, e.Date) && !slices.Contains(out, strings.TrimSpace(l.Name)) {
			out = append(out, strings.TrimSpace(l.Name))
		}
	}
	return out
}

// mustThaw: the line is meat or seafood, some of it is frozen, and nothing
// outside the freezer is still good on date.
func (k ThawKitchen) mustThaw(l ThawWant, date string) bool {
	items := k.matching(l.IngredientID)
	if len(items) == 0 {
		key := nameKey(l.Name)
		for _, s := range k.Stock {
			p, ok := k.Products[s.ProductID]
			if ok && !p.Leftover && (s.ProductID == l.ProductID || nameKey(p.Name) == key) {
				items = append(items, s)
			}
		}
	}
	frozen := false
	for _, s := range items {
		switch {
		case s.Frozen:
			frozen = frozen || k.thaws(l, s)
		case s.ExpiresOn == "" || s.ExpiresOn >= date:
			return false
		}
	}
	return frozen
}

// matching is the stock of the ingredient or a kind of it, else of something
// it is a kind of (as matchingItems does on the web).
func (k ThawKitchen) matching(ingredient string) []ThawStock {
	if ingredient == "" {
		return nil
	}
	pick := func(ok func(own string) bool) (out []ThawStock) {
		for _, s := range k.Stock {
			p, found := k.Products[s.ProductID]
			if found && !p.Leftover && (p.IngredientID != "" && ok(p.IngredientID) || slices.ContainsFunc(p.ExtraIDs, ok)) {
				out = append(out, s)
			}
		}
		return out
	}
	items := pick(func(own string) bool { return slices.Contains(k.ancestry(own), ingredient) })
	if len(items) == 0 {
		broader := k.ancestry(ingredient)
		if len(broader) > 1 {
			items = pick(func(own string) bool { return slices.Contains(broader[1:], own) })
		}
	}
	return items
}

// ancestry is the ingredient and what it is a kind of (bounded, cycle-safe).
func (k ThawKitchen) ancestry(id string) []string {
	var out []string
	for id != "" && len(out) < 16 && !slices.Contains(out, id) {
		i, ok := k.Ingredients[id]
		if !ok {
			break
		}
		out = append(out, id)
		id = i.ParentID
	}
	return out
}

func (k ThawKitchen) thaws(l ThawWant, s ThawStock) bool {
	p := k.Products[s.ProductID]
	category := k.Ingredients[l.IngredientID].CategoryID
	if category == "" {
		category = k.Ingredients[p.IngredientID].CategoryID
	}
	if category == "" {
		category = p.CategoryID
	}
	slug := k.Categories[category]
	return slug == "meat" || slug == "seafood"
}

// nameKey matches keys.ts mealKey.
func nameKey(name string) string {
	return strings.Join(strings.Fields(strings.ToLower(norm.NFKC.String(name))), " ")
}
