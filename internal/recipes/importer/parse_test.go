package importer

import (
	"testing"

	"github.com/a-jay98/stockpot/internal/recipes/lines"
)

// Built lines read back through the recipe line parser as the LLM's parts.
func TestItemLineRoundTrips(t *testing.T) {
	for _, c := range []struct {
		it                    item
		want, qty, unit, name string
	}{
		{item{Qty: "1", Unit: "tbsp", Name: "garlic", Note: "grated"}, "1 tbsp garlic, grated", "1", "tbsp", "garlic"},
		{item{Qty: "۲", Unit: "kg", Name: "eggplant"}, "2 kg eggplant", "2", "kg", "eggplant"},
		{item{Qty: "3", Name: "large onions"}, "3 large onions", "3", "ea", "large onions"},
		{item{Qty: "1 1/2", Unit: "cup", Name: "rice, basmati"}, "1 1/2 cup rice basmati", "1.5", "cup", "rice basmati"},
		{item{Qty: "2 - 3", Unit: "clove", Name: "garlic"}, "2-3 clove garlic", "2", "clove", "garlic"},
		{item{Unit: "tsp", Name: "salt", Note: "to taste"}, "salt, to taste", "", "", "salt"},
		{item{Unit: "pinch", Name: "saffron"}, "1 pinch saffron", "", "", "saffron"},
		{item{Qty: "some", Unit: "cup", Name: "kashk 😎"}, "kashk", "", "", "kashk"},
		{item{Text: "نمک", Name: ""}, "نمک", "", "", "نمک"},
		{item{Qty: "1", Unit: "parsec", Name: "sugar"}, "1 sugar", "1", "ea", "sugar"},
	} {
		got := c.it.line()
		if got != c.want {
			t.Errorf("%+v → %q, want %q", c.it, got, c.want)
			continue
		}
		p := lines.Parse(got)
		if sp(p.Qty) != c.qty || sp(p.Unit) != c.unit || p.Name != c.name {
			t.Errorf("%q parses as qty %q unit %q name %q", got, sp(p.Qty), sp(p.Unit), p.Name)
		}
	}
}

func sp(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func TestStripEmoji(t *testing.T) {
	for in, want := range map[string]string{
		"1 ق چ\u200c شکر 😎":              "1 ق چ\u200c شکر",
		"Be generous 😎, really 😍":        "Be generous, really",
		"👨‍🍳 Chef's tip ⭐️\nline two 🇮🇷": "Chef's tip\nline two",
		"200 °C, ½ cup":                  "200 °C, ½ cup",
		"می\u200cخوریم":                  "می\u200cخوریم", // ZWNJ kept
	} {
		if got := stripEmoji(in); got != want {
			t.Errorf("%q → %q, want %q", in, got, want)
		}
	}
}

func TestParsedDraftKeepsWrittenLines(t *testing.T) {
	p := parsed{IsRecipe: true, Lang: "fa", Title: "کشک بادمجان 😎", Ingredients: []group{{Items: []item{
		{Text: "دوکیلو بادمجون", Qty: "2", Unit: "kg", Name: "بادمجان"},
		{Text: "۱ ق غ سیر رنده شده", Qty: "1", Unit: "tbsp", Name: "سیر", Note: "رنده شده"},
	}}}}
	d := p.toDraft("llm")
	if d.Ingredients[0] != "2 kg بادمجان" || d.Ingredients[1] != "1 tbsp سیر, رنده شده" {
		t.Fatalf("lines %q", d.Ingredients)
	}
	if w := d.written(); w[0] != "دوکیلو بادمجون" || w[1] != "۱ ق غ سیر رنده شده" {
		t.Fatalf("written %q", w)
	}
	d.scrub()
	if d.Title != "کشک بادمجان" {
		t.Fatalf("title %q", d.Title)
	}
}
