package receipt

import (
	"regexp"
	"slices"
	"strings"
)

var (
	// itemNo is a store's item number or barcode.
	itemNo = regexp.MustCompile(`^\d{4,13}$`)
	// forItem is the item a discount names after a slash: "0000123456 / 654321",
	// "TPD/654321".
	forItem = regexp.MustCompile(`[/|\\]\s*(\d{4,13})\b`)
)

// itemNoOf is the item number printed in a line's text, "" without one.
func itemNoOf(text string) string {
	if no := discountFor(text); no != "" {
		return no
	}
	for _, t := range strings.Fields(text) {
		if itemNo.MatchString(t) {
			return t
		}
	}
	return ""
}

// discountFor is the number of the item a discount line says it is for.
func discountFor(raw string) string {
	if m := forItem.FindStringSubmatch(raw); m != nil {
		return m[1]
	}
	return ""
}

// placeDiscounts puts every discount that names its item right after that
// item, where the app looks for it (web/src/features/receipts/prices.ts): a
// model may list the discounts at the end, and OCR may split lines. One
// without a number, or whose number no line has (misread), stays in place.
func placeDiscounts(lines []Line) []Line {
	type item struct {
		at, off   int // position in lines, money off so far
		discounts []Line
	}
	var items []*item
	for i, l := range lines {
		if l.PriceCents >= 0 {
			items = append(items, &item{at: i})
		}
	}
	placed := make([]bool, len(lines))
	for i, d := range lines {
		if d.PriceCents >= 0 {
			continue
		}
		no := discountFor(d.Raw)
		if no == "" {
			no = d.ItemNo
		}
		if no == "" {
			continue
		}
		// The nearest one above, else below; of an item bought twice, the one
		// with the fewest discounts.
		var best *item
		better := func(it *item) bool {
			if best == nil {
				return true
			}
			if above := it.at < i; above != (best.at < i) {
				return above
			}
			if a, b := len(it.discounts), len(best.discounts); a != b {
				return a < b
			}
			return it.at < i && it.at > best.at
		}
		for _, it := range items {
			if l := lines[it.at]; l.ItemNo == no && l.PriceCents > it.off-d.PriceCents && better(it) {
				best = it
			}
		}
		if best != nil {
			best.discounts = append(best.discounts, d)
			best.off -= d.PriceCents
			placed[i] = true
		}
	}
	out := make([]Line, 0, len(lines))
	for i, l := range lines {
		if placed[i] {
			continue
		}
		out = append(out, l)
		if n := slices.IndexFunc(items, func(it *item) bool { return it.at == i }); n >= 0 {
			out = append(out, items[n].discounts...)
		}
	}
	return out
}
