package receipt

import (
	_ "embed"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

//go:embed abbrev.json
var abbrevJSON []byte

type abbrevTable struct {
	Brands map[string]string `json:"brands"`
	Words  map[string]string `json:"words"`
}

var abbrevs = func() abbrevTable {
	var t abbrevTable
	if err := json.Unmarshal(abbrevJSON, &t); err != nil {
		panic("receipt: abbrev.json: " + err.Error())
	}
	return t
}()

// Expanded is what the abbreviation dictionary makes of a printed line.
type Expanded struct {
	// Name is the plain product name ("Black beans"), without brand or size.
	Name  string
	Brand string
	// Qty and Unit come from a size token ("540ML" → 540 ml), else empty.
	Qty, Unit string
	// Count is the packs in a multipack size ("4X454G" → 4 of 454 g).
	Count int
}

var (
	multiSize = regexp.MustCompile(`(?i)^(\d{1,2})X(\d+(?:[.,]\d+)?)(ml|l|g|gr|kg|lb|lbs|oz)$`)
	sizeToken = regexp.MustCompile(`(?i)^(\d+(?:[.,]\d+)?)(ml|l|g|gr|kg|lb|lbs|oz|pk|ct|ea)$`)
	priceTok  = regexp.MustCompile(`^-?\$?\d+[.,]\d{2}-?$`)
	codeTok   = regexp.MustCompile(`^\d{4,}$`)
	// taxFlag is the code a chain prints after the price for the tax class
	// (HMRJ, MRJ, H, GST, …): never part of the name.
	taxFlag = regexp.MustCompile(`^(?:[A-Z]|[HMRJ]{2,4}|GST|HST|PST|QST|TPS|TVQ)$`)
)

var sizeUnits = map[string]string{
	"ml": "ml", "l": "l", "g": "g", "gr": "g", "kg": "kg", "lb": "lb", "lbs": "lb", "oz": "oz", "pk": "ea", "ct": "ea", "ea": "ea",
}

// Expand turns a printed receipt line ("PC BLK BEANS 540ML") into a name
// ("Black beans"), brand (President's Choice) and size (540 ml) using the
// seeded dictionary. Item codes, prices and tax flags are dropped.
func Expand(raw string) Expanded {
	toks := strings.Fields(raw)
	// Trailing price and tax flags ("3.99 HMRJ"), leading item codes.
	for len(toks) > 0 {
		last := toks[len(toks)-1]
		if priceTok.MatchString(last) || (len(toks) > 1 && taxFlag.MatchString(last) && priceTok.MatchString(toks[len(toks)-2])) {
			toks = toks[:len(toks)-1]
			continue
		}
		break
	}
	for len(toks) > 0 && codeTok.MatchString(toks[0]) {
		toks = toks[1:]
	}
	var e Expanded
	var words []string
	for i, t := range toks {
		up := strings.ToUpper(strings.Trim(t, ".,:;*"))
		if up == "" {
			continue
		}
		if i == 0 {
			if b, ok := abbrevs.Brands[up]; ok {
				e.Brand = b
				continue
			}
		}
		if m := multiSize.FindStringSubmatch(up); m != nil {
			e.Count, _ = strconv.Atoi(m[1])
			e.Qty, e.Unit = strings.ReplaceAll(m[2], ",", "."), sizeUnits[strings.ToLower(m[3])]
			continue
		}
		if m := sizeToken.FindStringSubmatch(up); m != nil {
			e.Qty, e.Unit = strings.ReplaceAll(m[1], ",", "."), sizeUnits[strings.ToLower(m[2])]
			continue
		}
		// "2 KG": a number followed by a unit word.
		if i+1 < len(toks) && isNumber(up) {
			if u, ok := sizeUnits[strings.ToLower(strings.Trim(toks[i+1], ".,"))]; ok && u != "ea" {
				e.Qty, e.Unit = strings.ReplaceAll(up, ",", "."), u
				toks[i+1] = ""
				continue
			}
		}
		if codeTok.MatchString(up) || strings.Trim(up, "?#*") == "" {
			continue
		}
		if w, ok := abbrevs.Words[up]; ok {
			words = append(words, w)
			continue
		}
		words = append(words, strings.ToLower(strings.Trim(t, "?*#")))
	}
	e.Name = sentence(strings.Join(words, " "))
	return e
}

func isNumber(s string) bool {
	if s == "" {
		return false
	}
	dot := false
	for _, r := range s {
		switch {
		case r >= '0' && r <= '9':
		case (r == '.' || r == ',') && !dot:
			dot = true
		default:
			return false
		}
	}
	return true
}

// sentence capitalizes the first letter and collapses spaces.
func sentence(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	r, n := utf8.DecodeRuneInString(s)
	if n == 0 {
		return ""
	}
	return string(unicode.ToUpper(r)) + s[n:]
}
