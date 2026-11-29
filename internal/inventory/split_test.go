package inventory

import (
	"strings"
	"testing"
)

func TestSplitEvenly(t *testing.T) {
	for _, c := range []struct {
		total string
		n     int
		want  []string
	}{
		{"1", 3, []string{"0.333", "0.333", "0.334"}},
		{"1.500", 3, []string{"0.5", "0.5", "0.5"}},
		{"10", 4, []string{"2.5", "2.5", "2.5", "2.5"}},
		{"0.0005", 1, []string{"0.0005"}},
		{"0.002", 3, nil},
	} {
		got, ok := splitEvenly(c.total, c.n, 3)
		if ok != (c.want != nil) || strings.Join(got, ",") != strings.Join(c.want, ",") {
			t.Errorf("splitEvenly(%s, %d) = %v %v, want %v", c.total, c.n, got, ok, c.want)
		}
	}
}

func TestPlanSplit(t *testing.T) {
	kg, q, por := "kg", func(s string) *string { return &s }, func(n int) *int { return &n }
	pack := Amount{Kind: "exact", Quantity: q("1.500"), Unit: &kg}
	soup := Amount{Kind: "portions", Portions: por(6)}

	// Explicit amounts: parts take what they ask for, the item keeps the rest.
	p, err := PlanSplit(pack, 3, []Amount{{Quantity: q("0.5")}, {Quantity: q("0.25")}, {Quantity: q("0.4")}})
	if err != nil || *p.Taken.Quantity != "1.15" || *p.Left.Quantity != "0.35" || p.Gone() || *p.Parts[1].Unit != "kg" || p.Parts[1].Kind != "exact" {
		t.Fatalf("explicit: %+v %v", p, err)
	}
	if p, err := PlanSplit(pack, 2, []Amount{{Quantity: q("1")}, {Quantity: q("0.5")}}); err != nil || !p.Gone() {
		t.Fatalf("exact fit should finish the item: %+v %v", p, err)
	}
	if p, err := PlanSplit(soup, 2, []Amount{{Portions: por(2)}, {Portions: por(1)}}); err != nil || *p.Left.Portions != 3 || *p.Taken.Portions != 3 {
		t.Fatalf("portions: %+v %v", p, err)
	}

	// Equal parts share what the item holds.
	if p, err := PlanSplit(pack, 4, nil); err != nil || *p.Parts[0].Quantity != "0.375" || !p.Gone() {
		t.Fatalf("equal: %+v %v", p, err)
	}

	for _, c := range []struct {
		name string
		have Amount
		n    int
		want []Amount
		msg  string
	}{
		{"too much", pack, 2, []Amount{{Quantity: q("1")}, {Quantity: q("0.6")}}, "the parts add up to 1.6 kg but only 1.5 kg left"},
		{"too many portions", soup, 2, []Amount{{Portions: por(4)}, {Portions: por(3)}}, "the parts add up to 7 portions but only 6 portions left"},
		{"not a plain decimal", pack, 1, []Amount{{Quantity: q("0x10")}}, "invalid quantity"},
		{"zero part", pack, 2, []Amount{{Quantity: q("1")}, {Quantity: q("0")}}, "above zero"},
		{"empty part", pack, 2, []Amount{{Quantity: q("1")}, {}}, "quantity and a unit"},
		{"wrong kind", soup, 1, []Amount{{Quantity: q("1")}}, "count of portions"},
		{"count mismatch", pack, 3, []Amount{{Quantity: q("1")}}, "one amount per part"},
		{"level", Amount{Kind: "level", Level: q("half")}, 2, nil, "rough-level"},
		{"too little to share", Amount{Kind: "portions", Portions: por(1)}, 2, nil, "too little"},
	} {
		_, err := PlanSplit(c.have, c.n, c.want)
		if err == nil || !strings.Contains(err.Error(), c.msg) {
			t.Errorf("%s: got %v, want %q", c.name, err, c.msg)
		}
	}
}
