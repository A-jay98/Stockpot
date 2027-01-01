package text

import "strings"

// unitWords are the words people type after a quantity, by unit code. The
// web's table is web/src/features/catalog/suggest/units.ts; the "units" part
// of testdata/parse.json checks both.
var unitWords = map[string]string{
	"g": "g", "gram": "g", "grams": "g",
	"kg": "kg", "kgs": "kg", "kilo": "kg", "kilos": "kg",
	"lb": "lb", "lbs": "lb", "pound": "lb", "pounds": "lb",
	"oz": "oz", "ounce": "oz", "ounces": "oz",
	"ml": "ml",
	"l":  "l", "lt": "l", "litre": "l", "litres": "l", "liter": "l", "liters": "l",
	"tsp": "tsp", "tbsp": "tbsp",
	"cup": "cup", "cups": "cup",
	"ea": "ea", "each": "ea",
	"pack": "pack", "packs": "pack",
	"bag": "bag", "bags": "bag",
	"can": "can", "cans": "can",
	"jar": "jar", "jars": "jar",
	"bottle": "bottle", "bottles": "bottle",
	"box": "box", "boxes": "box",
	"bunch": "bunch", "bunches": "bunch",
	"head": "head", "heads": "head",
	"tub": "tub", "tubs": "tub",
	"carton": "carton", "cartons": "carton",
}

// Unit is the unit code a word means ("litres" is l), or "".
func Unit(word string) string { return unitWords[strings.ToLower(word)] }
