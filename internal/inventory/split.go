package inventory

import (
	"fmt"
	"math/big"
	"strings"

	"github.com/a-jay98/stockpot/internal/commands"
)

// SplitPlan is what a split does to an item: each part's amount, the total
// taken off and what the item keeps.
type SplitPlan struct {
	Parts []Amount
	Taken Amount
	Left  Amount
}

// Gone reports whether the split leaves nothing, so the item is finished.
func (p SplitPlan) Gone() bool {
	if p.Left.Kind == "exact" {
		return isZero(*p.Left.Quantity)
	}
	return *p.Left.Portions == 0
}

// PlanSplit works out a split of an item holding have (an exact or portions
// amount) into n parts. With want nil the parts share have evenly (quantities
// to 3 decimals, the last part taking the rest). Otherwise want gives each
// part's amount (Quantity for exact items, Portions for portions items; kind
// and unit come from have), and parts that add up to more than have are
// refused, e.g. when a consume synced after the client read the item. The
// split sheet and the capture split block (split.amounts) share it.
func PlanSplit(have Amount, n int, want []Amount) (SplitPlan, error) {
	if have.Kind != "exact" && have.Kind != "portions" {
		return SplitPlan{}, commands.Invalid("a rough-level item can't be split")
	}
	if have.Kind == "exact" && (have.Quantity == nil || have.Unit == nil) {
		return SplitPlan{}, commands.Invalid("an exact amount is a quantity and a unit")
	}
	if have.Kind == "portions" && have.Portions == nil {
		return SplitPlan{}, commands.Invalid("a portions amount is a count of portions")
	}
	if n < 1 || (want != nil && len(want) != n) {
		return SplitPlan{}, commands.Invalid("give one amount per part")
	}
	if want == nil {
		var err error
		if want, err = shareEvenly(have, n); err != nil {
			return SplitPlan{}, err
		}
	}
	plan := SplitPlan{Parts: make([]Amount, n)}
	for i, w := range want {
		a := Amount{Kind: have.Kind, Quantity: w.Quantity, Portions: w.Portions}
		if have.Kind == "exact" {
			a.Unit = have.Unit
		}
		if err := a.validate(false); err != nil {
			return SplitPlan{}, err
		}
		plan.Parts[i] = a
	}

	if have.Kind == "portions" {
		sum := 0
		for _, a := range plan.Parts {
			sum += *a.Portions
		}
		if sum > *have.Portions {
			return SplitPlan{}, commands.Invalid("the parts add up to %s but only %s left; check the amounts and split again",
				portionsText(sum), portionsText(*have.Portions))
		}
		left := *have.Portions - sum
		plan.Taken = Amount{Kind: "portions", Portions: &sum}
		plan.Left = Amount{Kind: "portions", Portions: &left}
		return plan, nil
	}

	total := parseDec(*have.Quantity)
	sum := dec{n: new(big.Int)}
	for _, a := range plan.Parts {
		sum = sum.add(parseDec(*a.Quantity))
	}
	if sum.cmp(total) > 0 {
		return SplitPlan{}, commands.Invalid("the parts add up to %s but only %s left; check the amounts and split again",
			qtyText(sum.String(), *have.Unit), qtyText(total.String(), *have.Unit))
	}
	taken, left := sum.String(), total.sub(sum).String()
	plan.Taken = Amount{Kind: "exact", Quantity: &taken, Unit: have.Unit}
	plan.Left = Amount{Kind: "exact", Quantity: &left, Unit: have.Unit}
	return plan, nil
}

// shareEvenly gives each of n parts an even share of have. Every part must
// get something.
func shareEvenly(have Amount, n int) ([]Amount, error) {
	out := make([]Amount, n)
	if have.Kind == "exact" {
		shares, ok := splitEvenly(*have.Quantity, n, 3)
		if !ok {
			return nil, commands.Invalid("too little left to split into %d parts", n)
		}
		for i := range out {
			out[i].Quantity = &shares[i]
		}
		return out, nil
	}
	total := *have.Portions
	if total < n {
		return nil, commands.Invalid("too little left to split into %d parts", n)
	}
	for i := range out {
		share := total / n
		if i < total%n {
			share++
		}
		out[i].Portions = &share
	}
	return out, nil
}

func portionsText(n int) string {
	if n == 1 {
		return "1 portion"
	}
	return fmt.Sprintf("%d portions", n)
}

func qtyText(q, unit string) string {
	if unit == "ea" {
		return q
	}
	return q + " " + unit
}

// dec is an exact decimal: n / 10^scale.
type dec struct {
	n     *big.Int
	scale int
}

// parseDec reads a decimal string that units.ParseQuantity accepted.
func parseDec(s string) dec {
	intPart, frac, _ := strings.Cut(strings.TrimSpace(s), ".")
	n, ok := new(big.Int).SetString(intPart+frac, 10)
	if !ok {
		n = new(big.Int)
	}
	return dec{n: n, scale: len(frac)}
}

func (d dec) at(scale int) *big.Int {
	return new(big.Int).Mul(d.n, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(scale-d.scale)), nil))
}

func (d dec) add(e dec) dec {
	s := max(d.scale, e.scale)
	return dec{n: new(big.Int).Add(d.at(s), e.at(s)), scale: s}
}

func (d dec) sub(e dec) dec {
	s := max(d.scale, e.scale)
	return dec{n: new(big.Int).Sub(d.at(s), e.at(s)), scale: s}
}

func (d dec) cmp(e dec) int {
	s := max(d.scale, e.scale)
	return d.at(s).Cmp(e.at(s))
}

func (d dec) String() string { return formatScaled(d.n, d.scale) }

// splitEvenly cuts the decimal string total into n parts, each rounded down
// to places decimals, the last taking the rest (the web client's splitEvenly
// does the same). ok is false when a part would be zero.
func splitEvenly(total string, n, places int) (parts []string, ok bool) {
	intPart, frac, _ := strings.Cut(strings.TrimSpace(total), ".")
	scale := max(len(frac), places)
	whole, valid := new(big.Int).SetString(intPart+frac+strings.Repeat("0", scale-len(frac)), 10)
	if !valid || n < 1 {
		return nil, false
	}
	unit := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(scale-places)), nil)
	share := new(big.Int).Quo(whole, big.NewInt(int64(n)))
	share.Quo(share, unit).Mul(share, unit)
	last := new(big.Int).Sub(whole, new(big.Int).Mul(share, big.NewInt(int64(n-1))))
	if (n > 1 && share.Sign() <= 0) || last.Sign() <= 0 {
		return nil, false
	}
	for range n - 1 {
		parts = append(parts, formatScaled(share, scale))
	}
	return append(parts, formatScaled(last, scale)), true
}

// formatScaled prints n / 10^scale without trailing zeros.
func formatScaled(n *big.Int, scale int) string {
	digits := n.String()
	if scale == 0 {
		return digits
	}
	if len(digits) <= scale {
		digits = strings.Repeat("0", scale-len(digits)+1) + digits
	}
	out := strings.TrimRight(digits[:len(digits)-scale]+"."+digits[len(digits)-scale:], "0")
	return strings.TrimSuffix(out, ".")
}
