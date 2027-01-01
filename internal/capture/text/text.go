// Package text reads typed and dictated lists: "2L milk, dozen eggs and
// bread" → items. It is the Go port of web/src/features/capture/text/parse.ts,
// for text that arrives without the app (the public API). Both run the cases
// in testdata/parse.json, so a change in one fails the other.
//
// Go's regexp has no lookaround. A trailing lookahead is written as a last
// group that find leaves out of the match; commas and known pairs, which
// need a look behind, are split by hand.
package text

import (
	"math/big"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/a-jay98/stockpot/internal/units"
)

// Item is one thing read from the text. Empty fields weren't said.
type Item struct {
	// Name is what's left once amounts, dates and places are read off, "" when nothing is.
	Name string
	Qty  string // decimal
	Unit string // unit code
	// Count is packs of that amount: "2 x 500 g" is 2 × 500 g. 0 when there is one.
	Count int
	// Level is a rough amount ("some", "half a bottle"): full, most, half, low or almost_out.
	Level      string
	ExpiresOn  string // YYYY-MM-DD
	ExpiryKind string // use_by or best_before
	// UnsureDate is a date that was written but can't be read for sure ("05/06/27").
	UnsureDate string
	Location   string // fridge, freezer or pantry
}

// Total is the whole quantity: "2 x 500 g" is 1000. "" without one.
func (i Item) Total() string {
	if i.Count < 2 || i.Qty == "" {
		return i.Qty
	}
	q, ok := new(big.Rat).SetString(i.Qty)
	if !ok {
		return ""
	}
	return units.Format(q.Mul(q, big.NewRat(int64(i.Count), 1)), 3)
}

// KnownPairs contain "and" but are one thing. Ingredient names add to these.
var KnownPairs = []string{
	"salt and pepper",
	"mac and cheese",
	"half and half",
	"sweet and sour sauce",
	"oil and vinegar",
	"fish and chips",
	"pork and beans",
	"peanut butter and jelly",
	"shampoo and conditioner",
	"bread and butter pickles",
}

// Parse reads the items of text. today is YYYY-MM-DD; pairs are the names
// with "and" in them that stay one item (nil: KnownPairs).
func Parse(text, today string, pairs []string) []Item {
	segments := Split(text, pairs)
	out := make([]Item, len(segments))
	for i, s := range segments {
		out[i] = parseItem(s, today)
	}
	return out
}

// pattern is a regexp, with lookahead set when its last group only looks at
// what follows and isn't part of the match.
type pattern struct {
	*regexp.Regexp
	lookahead bool
}

// re compiles expr ignoring case.
func re(expr string) pattern { return pattern{regexp.MustCompile("(?i)" + expr), false} }

// ahead is re for an expr whose last group is a lookahead.
func ahead(expr string) pattern { return pattern{regexp.MustCompile("(?i)" + expr), true} }

// match is a found pattern: its groups (group 0 is the whole match) and where it was.
type match struct {
	groups     []string
	start, end int
}

func (p pattern) find(s string) *match {
	at := p.FindStringSubmatchIndex(s)
	if at == nil {
		return nil
	}
	m := &match{start: at[0], end: at[1]}
	for i := 0; i < len(at); i += 2 {
		g := ""
		if at[i] >= 0 {
			g = s[at[i]:at[i+1]]
		}
		m.groups = append(m.groups, g)
	}
	if p.lookahead {
		m.end = at[len(at)-2]
	}
	return m
}

// cut removes m from s, leaving a space.
func (m *match) cut(s string) string { return s[:m.start] + " " + s[m.end:] }

// ---------------------------------------------------------------------------
// Splitting

const protect = "\x01"

var (
	pairWord  = regexp.MustCompile(`(?i) (and|&) `)
	separator = regexp.MustCompile(`(?i)\n|;|,|\.\s+(\p{L})|\s+(?:and|&|plus)\s+`)
	leadAnd   = regexp.MustCompile(`(?i)^\s*(?:and|&|plus|also)\s+`)
)

// plainSpaces turns every space but the new line into ' ', so that \s means
// what it does in JavaScript.
func plainSpaces(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r == '\r':
			return -1
		case r == '\t', r == '\v', r == '\f', r == '\uFEFF', unicode.Is(unicode.Z, r):
			return ' '
		}
		return r
	}, s)
}

// Split cuts a list into items: new lines, semicolons, commas (not in
// "1,5"), sentence ends and " and " between items ("salt and pepper" stays
// one item).
func Split(text string, pairs []string) []string {
	if pairs == nil {
		pairs = KnownPairs
	}
	t := plainSpaces(strings.ToValidUTF8(text, "\uFFFD"))
	lower := strings.ToLower(t)
	seen := map[string]bool{}
	for _, p := range pairs {
		p = strings.ToLower(strings.TrimSpace(p))
		if !seen[p] && pairWord.MatchString(p) && strings.Contains(lower, p) {
			t = protectPair(t, p)
		}
		seen[p] = true
	}

	var out []string
	add := func(s string) {
		s = strings.ReplaceAll(s, protect, " ")
		s = leadAnd.ReplaceAllString(s, "")
		s = strings.TrimRight(s, " \n.!?…")
		if s = strings.Trim(s, " \n"); s != "" {
			out = append(out, s)
		}
	}
	from := 0
	for at := 0; at < len(t); {
		m := separator.FindStringSubmatchIndex(t[at:])
		if m == nil {
			break
		}
		start, end := at+m[0], at+m[1]
		if m[2] >= 0 { // the letter after a sentence end belongs to the next item
			end = at + m[2]
		}
		at = end
		if t[start] == ',' && start > 0 && digit(t[start-1]) && end < len(t) && digit(t[end]) {
			continue // "1,5"
		}
		add(t[from:start])
		from = end
	}
	add(t[from:])
	return out
}

func digit(b byte) bool { return b >= '0' && b <= '9' }

// protectPair hides the "and" of pair wherever it stands as whole words in t.
func protectPair(t, pair string) string {
	find := regexp.MustCompile("(?i)" + regexp.QuoteMeta(pair))
	var b strings.Builder
	for at := 0; ; {
		m := find.FindStringIndex(t[at:])
		if m == nil {
			b.WriteString(t[at:])
			return b.String()
		}
		start, end := at+m[0], at+m[1]
		before, _ := utf8.DecodeLastRuneInString(t[:start])
		after, _ := utf8.DecodeRuneInString(t[end:])
		if unicode.IsLetter(before) || unicode.IsLetter(after) {
			_, n := utf8.DecodeRuneInString(t[start:])
			b.WriteString(t[at : start+n])
			at = start + n
			continue
		}
		b.WriteString(t[at:start])
		b.WriteString(pairWord.ReplaceAllString(t[start:end], protect+"${1}"+protect))
		at = end
	}
}

// ---------------------------------------------------------------------------
// Numbers

var numberWords = map[string]int64{
	"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
	"eleven": 11, "twelve": 12, "fifteen": 15, "twenty": 20, "couple": 2,
}

var fractionSigns = strings.NewReplacer("½", "1/2", "¼", "1/4", "¾", "3/4", "⅓", "1/3")

// num is a number as typed: "2", "1.5", "1,5", "1/2", "1 1/2", "½", "two".
const num = `(?:\d+\s+\d+/\d+|\d+/\d+|\d+(?:[.,]\d+)?|[½¼¾⅓]|` +
	`one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|couple)`

var (
	mixedNumber = regexp.MustCompile(`^(\d+)\s+(\d+/\d+)$`)
	plainNumber = regexp.MustCompile(`^(?:\d+/\d+|\d+(?:\.\d+)?)$`)
	// big.Rat would read "1/010" as octal. (Zeros after a decimal point stay.)
	leadingZeros = regexp.MustCompile(`(^|/)0+(\d)`)
)

func decimal(s string) string { return leadingZeros.ReplaceAllString(s, "$1$2") }

// number reads what num matched, nil when it isn't one after all ("1/0").
func number(s string) *big.Rat {
	t := fractionSigns.Replace(strings.ToLower(strings.TrimSpace(s)))
	if n, ok := numberWords[t]; ok {
		return big.NewRat(n, 1)
	}
	whole := new(big.Rat)
	if m := mixedNumber.FindStringSubmatch(t); m != nil {
		whole.SetString(decimal(m[1]))
		t = m[2]
	}
	t = strings.Replace(t, ",", ".", 1)
	if !plainNumber.MatchString(t) {
		return nil
	}
	r, ok := new(big.Rat).SetString(decimal(t))
	if !ok { // a zero denominator
		return nil
	}
	return r.Add(r, whole)
}

// quantity is number as a decimal, "" when it isn't above zero.
func quantity(s string) string {
	r := number(s)
	if r == nil || r.Sign() <= 0 {
		return ""
	}
	return units.Format(r, 3)
}

// ---------------------------------------------------------------------------
// Items

var levelStarts = []struct {
	pattern
	level string
}{
	{re(`^(?:almost|nearly) (?:out of|empty|gone)\s+(?:of\s+)?`), "almost_out"},
	{re(`^(?:running )?low (?:on|of)\s+`), "low"},
	{re(`^(?:a (?:little|bit)(?: bit)?(?: of)?)\s+`), "low"},
	{re(`^most of (?:a |an |the )?`), "most"},
	{re(`^(?:some|a few|a bit of|a little bit of|a full)\s+`), "full"},
}

var levelEnds = []struct {
	pattern
	level string
}{
	{re(`\s+(?:is |are )?(?:almost|nearly) (?:out|empty|gone)$`), "almost_out"},
	{re(`\s+(?:is |are )?(?:running )?low$`), "low"},
	{re(`\s+(?:is |are )?half (?:full|empty|left)$`), "half"},
}

var places = map[string]string{
	"fridge": "fridge", "refrigerator": "fridge", "freezer": "freezer",
	"pantry": "pantry", "cupboard": "pantry", "cabinet": "pantry",
}

const place = `(fridge|refrigerator|freezer|pantry|cupboard|cabinet)`

var (
	inPlace     = ahead(`\s(?:goes in|in|into|for|to)\s+(?:the\s+)?` + place + `(\s)`)
	endPlace    = re(`\s` + place + `\s*$`)
	halfA       = re(`^half\s+(?:an?\s+)?(\p{L}+)\s+(?:of\s+)?`)
	frozen      = ahead(`^frozen\s+(\S)`)
	article     = re(`^(?:an?|some)\s+`)
	spaces      = regexp.MustCompile(`\s+`)
	filler      = regexp.MustCompile(`(?i)^(?:the|of)\s+`)
	startsWithB = regexp.MustCompile(`(?i)^b`)
)

func tidy(s string) string {
	s = strings.Trim(spaces.ReplaceAllString(s, " "), " ,:;-")
	return strings.TrimSpace(filler.ReplaceAllString(s, ""))
}

// parseItem reads amount, rough level, expiry and place off one item.
func parseItem(raw, today string) Item {
	var out Item
	s := " " + strings.TrimSpace(raw) + " "

	// Expiry: "use by friday", "exp 12/05", then "good for a week".
	if m := prefixedDate.find(s); m != nil {
		if on, unsure := readDate(m.groups[2], today); on != "" || unsure != "" {
			out.ExpiryKind = "use_by"
			if startsWithB.MatchString(m.groups[1]) {
				out.ExpiryKind = "best_before"
			}
			out.ExpiresOn, out.UnsureDate = on, unsure
			s = m.cut(s)
		}
	} else if m := relativeDate.find(s); m != nil {
		if on := spanDays(m.groups[1], today); on != "" {
			out.ExpiresOn, out.ExpiryKind = on, "use_by"
			s = m.cut(s)
		}
	}

	// Place: "in the freezer", "for the pantry", a trailing "fridge".
	m := inPlace.find(s)
	if m == nil {
		m = endPlace.find(s)
	}
	if m != nil && strings.TrimSpace(s[:m.start]) != "" {
		out.Location = places[strings.ToLower(m.groups[1])]
		s = m.cut(s)
	}
	s = tidy(s)

	// Rough levels: "some onions", "almost out of rice", "rice almost out".
	for _, l := range levelStarts {
		if m := l.find(s); m != nil {
			out.Level = l.level
			s = tidy(s[m.end:])
			break
		}
	}
	if out.Level == "" {
		for _, l := range levelEnds {
			if m := l.find(s); m != nil {
				out.Level = l.level
				s = tidy(s[:m.start])
				break
			}
		}
	}

	// "half a bottle of olive oil" is a level; "half a kg of rice" is 0.5 kg.
	if out.Level == "" {
		if m := halfA.find(s); m != nil {
			switch u := Unit(m.groups[1]); u {
			case "":
			case "kg", "l", "lb", "cup":
				out.Qty, out.Unit = "0.5", u
				s = tidy(s[m.end:])
			default:
				out.Level = "half"
				s = tidy(s[m.end:])
			}
		}
	}
	if out.Level == "" && out.Qty == "" {
		s = readAmount(s, &out)
	}

	// "frozen dumplings": dumplings, in the freezer (the resolver's rule).
	if m := frozen.find(s); m != nil {
		if out.Location == "" {
			out.Location = "freezer"
		}
		s = tidy(s[m.end:])
	}
	if m := article.find(s); m != nil {
		s = s[m.end:]
	}
	out.Name = Capital(tidy(s))
	return out
}

// Capital is s with its first letter in upper case.
func Capital(s string) string {
	r, n := utf8.DecodeRuneInString(s)
	if n == 0 {
		return s
	}
	return string(unicode.ToUpper(r)) + s[n:]
}

type end int

const (
	none  end = iota // not an amount after all
	start            // the amount was at the start
	tail             // at the end
)

// amountRules fill out and say which end of the text the amount was at.
var amountRules = []struct {
	pattern
	read func(g []string, out *Item) end
}{
	{re(`^half\s+(?:a\s+)?dozen\b(?:\s+of)?`), func(_ []string, out *Item) end {
		out.Qty, out.Unit = "6", "ea"
		return start
	}},
	{re(`^(?:(` + num + `|an?)\s+)?dozens?\b(?:\s+of)?`), func(g []string, out *Item) end {
		n := number(g[1]) // nil for "a dozen"
		if n == nil || n.Sign() <= 0 {
			n = big.NewRat(1, 1)
		}
		out.Qty, out.Unit = units.Format(n.Mul(n, big.NewRat(12, 1)), 3), "ea"
		return start
	}},
	// 2 x 500 g
	{re(`^(\d+)\s*[x×]\s*(` + num + `)\s*(\p{L}+)\b(?:\s+of\b)?`), func(g []string, out *Item) end {
		count, q, u := number(g[1]), quantity(g[2]), Unit(g[3])
		if q == "" || u == "" || count.Sign() <= 0 || count.Cmp(big.NewRat(100, 1)) > 0 {
			return none
		}
		if n := int(count.Num().Int64()); n > 1 {
			out.Count = n
		}
		out.Qty, out.Unit = q, u
		return start
	}},
	// 2L, 500 g, 2 cans of, two bags of
	{re(`^(` + num + `)\s*(\p{L}+)\.?(?:\s+of\b|\s|$)`), func(g []string, out *Item) end {
		q, u := quantity(g[1]), Unit(g[2])
		if q == "" || u == "" {
			return none
		}
		out.Qty, out.Unit = q, u
		return start
	}},
	// a bag of, one jar of, bag of
	{ahead(`^(?:(?:an?|one)\s+)?(\p{L}+)\s+of\s+(\S)`), func(g []string, out *Item) end {
		u := Unit(g[1])
		if u == "" {
			return none
		}
		out.Qty, out.Unit = "1", u
		return start
	}},
	// x6, 6x
	{re(`^(?:x\s*(\d+)|(\d+)\s*x)\s+`), func(g []string, out *Item) end {
		out.Qty = g[1] + g[2]
		return start
	}},
	// 3 apples, two onions, a couple of limes
	{ahead(`^(?:a\s+)?(` + num + `)\s+(?:of\s+)?(\p{L})`), func(g []string, out *Item) end {
		out.Qty = quantity(g[1])
		if out.Qty == "" {
			return none
		}
		return start
	}},
	// milk 2l, eggs x12, limes 4
	{re(`\s(?:x\s*(\d+)|(\d+)\s*x|(` + num + `)\s*(\p{L}+)?)$`), func(g []string, out *Item) end {
		q, u := quantity(g[1]+g[2]+g[3]), Unit(g[4])
		if q == "" || (g[4] != "" && u == "") {
			return none
		}
		out.Qty, out.Unit = q, u
		return tail
	}},
}

// readAmount reads a leading or trailing amount: "2L", "2 cans of", "a bag
// of", "dozen", "x6", "milk 2l". It returns what's left of s.
func readAmount(s string, out *Item) string {
	for _, rule := range amountRules {
		m := rule.find(s)
		if m == nil {
			continue
		}
		switch rule.read(m.groups, out) {
		case start:
			return tidy(s[m.end:])
		case tail:
			return tidy(s[:m.start])
		case none:
		}
	}
	return s
}
