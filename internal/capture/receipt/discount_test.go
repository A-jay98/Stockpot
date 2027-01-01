package receipt

import (
	"slices"
	"testing"
)

func TestPlaceDiscounts(t *testing.T) {
	item := func(raw, no string, cents int) Line { return Line{Raw: raw, ItemNo: no, PriceCents: cents} }
	off := func(raw string, cents int) Line { return Line{Raw: raw, PriceCents: -cents} }
	oil, jam, tea := item("OIL", "123456", 2199), item("JAM", "654321", 949), item("TEA", "", 500)
	oilOff, jamOff := off("0000111222 / 123456", 500), off("TPD/654321", 200)
	for name, c := range map[string]struct {
		in   []Line
		want []string
	}{
		"in place already":       {[]Line{oil, oilOff, jam, jamOff, tea}, []string{"OIL", oilOff.Raw, "JAM", jamOff.Raw, "TEA"}},
		"collected at the end":   {[]Line{oil, jam, tea, oilOff, jamOff}, []string{"OIL", oilOff.Raw, "JAM", jamOff.Raw, "TEA"}},
		"bought twice":           {[]Line{oil, oil, oilOff, oilOff}, []string{"OIL", oilOff.Raw, "OIL", oilOff.Raw}},
		"printed above its item": {[]Line{oilOff, tea, oil}, []string{"TEA", "OIL", oilOff.Raw}},
		"no such item":           {[]Line{oil, tea, jamOff}, []string{"OIL", "TEA", jamOff.Raw}},
		"more than the item":     {[]Line{jam, tea, off("TPD/654321", 1000)}, []string{"JAM", "TEA", "TPD/654321"}},
		"number given apart": {
			[]Line{oil, tea, {Raw: "RABAIS", ItemNo: "123456", PriceCents: -100}},
			[]string{"OIL", "RABAIS", "TEA"},
		},
		"no number": {[]Line{oil, tea, off("RABAIS", 100)}, []string{"OIL", "TEA", "RABAIS"}},
	} {
		var got []string
		for _, l := range placeDiscounts(c.in) {
			got = append(got, l.Raw)
		}
		if !slices.Equal(got, c.want) {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
	}
}
