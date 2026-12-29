package plan

import "github.com/a-jay98/stockpot/internal/settings"

// FlagMealPlanning shows meal planning (Me.mealPlanning).
var FlagMealPlanning = settings.Define(settings.Def[bool]{
	Key:         "flag.meal_planning",
	Default:     false,
	Description: "Meal planning: plan breakfast, lunch and dinner from Cook. Off: every way into it is hidden.",
})
