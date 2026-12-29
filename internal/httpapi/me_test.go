package httpapi

import (
	"testing"

	"github.com/a-jay98/stockpot/internal/identity"
)

func TestMeCarriesTheMealPlanningFlag(t *testing.T) {
	for name, c := range map[string]struct {
		flag func() bool
		want bool
	}{"not wired": {nil, false}, "off": {func() bool { return false }, false}, "on": {func() bool { return true }, true}} {
		if got := NewServer(Deps{MealPlanning: c.flag}).toMe(identity.Me{}).MealPlanning; got != c.want {
			t.Errorf("%s: mealPlanning = %v", name, got)
		}
	}
}
