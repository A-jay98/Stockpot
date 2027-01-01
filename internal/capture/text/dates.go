package text

import (
	"math"
	"math/big"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	month   = `(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`
	weekday = `(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)`
	ordinal = `(?:st|nd|rd|th)?`
	span    = `(?:` + num + `|an?)\s*(?:days?|weeks?|wks?|months?)`

	// date is anything a date can be, after "use by" and friends.
	date = `today|tonight|tomorrow|tmrw?` +
		`|(?:(?:this|next|on)\s+)?` + weekday +
		`|` + month + `\s*\d{1,2}` + ordinal + `(?:,?\s*\d{4})?` +
		`|\d{1,2}` + ordinal + `\s*(?:of\s+)?` + month + `(?:,?\s*\d{4})?` +
		`|\d{4}-\d{1,2}-\d{1,2}` +
		`|\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?` +
		`|(?:in|within)\s+` + span +
		`|next\s+(?:week|month)`

	datePrefix = `use\s+by|use\s+before|best\s+before|best\s+by|bb|exp(?:ires|iry|iring|\.)?(?:\s+on)?|expiring|` +
		`good\s+(?:until|till|til|thru|through)|until|till`
)

var (
	// "use by friday", "exp 12/05", "best before dec 3", "use within 3 days".
	prefixedDate = ahead(`(?:^|\s)(` + datePrefix + `|use)[:\s]+(` + date + `)($|[\s,.;])`)
	// "good for a week", "keeps 5 days", "in 3 days".
	relativeDate = ahead(`(?:^|\s)(?:(?:good|keeps|lasts|fine)\s+(?:for\s+)?|(?:in|within)\s+)(` + span + `)($|[\s,.;])`)

	spanParts    = regexp.MustCompile(`(?i)^(` + num + `|an?)\s*(day|week|wk|month)s?$`)
	tomorrow     = regexp.MustCompile(`^tmrw?$|^tomorrow$`)
	weekdayDate  = regexp.MustCompile(`^(?:(this|next|on) )?(` + weekday + `)$`)
	spanDate     = regexp.MustCompile(`^(?:in |within )?(` + span + `)$`)
	monthFirst   = regexp.MustCompile(`^(` + month + `) ?(\d{1,2})` + ordinal + `(?:,? ?(\d{4}))?$`)
	dayFirst     = regexp.MustCompile(`^(\d{1,2})` + ordinal + ` ?(?:of )?(` + month + `)(?:,? ?(\d{4}))?$`)
	isoDate      = regexp.MustCompile(`^(\d{4})-(\d{1,2})-(\d{1,2})$`)
	numericDate  = regexp.MustCompile(`^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?$`)
	monthNames   = []string{"jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"}
	weekdayNames = []string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}
)

func day(y, m, d int) time.Time { return time.Date(y, time.Month(m), d, 0, 0, 0, 0, time.UTC) }

// dateOf is the ISO date, "" when there is no such day.
func dateOf(y, m, d int) string {
	t := day(y, m, d)
	if m < 1 || m > 12 || d < 1 || t.Day() != d {
		return ""
	}
	return t.Format(time.DateOnly)
}

func addDays(today string, n int) string {
	t, _ := time.Parse(time.DateOnly, today)
	return t.AddDate(0, 0, n).Format(time.DateOnly)
}

// addMonths keeps the day, or takes the month's last when it is shorter.
func addMonths(today string, n int) string {
	t, _ := time.Parse(time.DateOnly, today)
	last := day(t.Year(), int(t.Month())+n+1, 0)
	return day(last.Year(), int(last.Month()), min(t.Day(), last.Day())).Format(time.DateOnly)
}

func atoi(s string) int { n, _ := strconv.Atoi(s); return n }

// nextOccurrence is the next date with this month and day on or after today.
func nextOccurrence(m, d int, today string) string {
	t, _ := time.Parse(time.DateOnly, today)
	for y := t.Year(); y <= t.Year()+4; y++ {
		if on := dateOf(y, m, d); on >= today { // "" is before any day
			return on
		}
	}
	return ""
}

// spanDays is today plus "3 days" or "a week", "" when it isn't a sensible span.
func spanDays(s, today string) string {
	m := spanParts.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return ""
	}
	n := 1.0
	if a := strings.ToLower(m[1]); a != "a" && a != "an" {
		r, ok := new(big.Rat).SetString(quantity(a))
		if !ok {
			return ""
		}
		n, _ = r.Float64()
	}
	if n <= 0 || n > 400 {
		return ""
	}
	round := func(f float64) int { return int(math.Floor(f + 0.5)) }
	switch strings.ToLower(m[2]) {
	case "month":
		if n == math.Trunc(n) {
			return addMonths(today, int(n))
		}
		return addDays(today, round(n*30))
	case "day":
		return addDays(today, round(n))
	}
	return addDays(today, round(n*7))
}

// readDate reads a date phrase: its ISO date, or the phrase as unsure, or
// neither when it is no date. Numeric dates are day/month or month/day
// (Canada uses both): the reading that is in the future and within 2 years
// wins; with no year, the nearer of the two. When both (or neither) fit, it's
// unsure.
func readDate(phrase, today string) (on, unsure string) {
	phrase = strings.TrimSpace(phrase)
	sure := func(on string) (string, string) {
		if on == "" {
			return "", phrase
		}
		return on, ""
	}
	p := spaces.ReplaceAllString(strings.ToLower(phrase), " ")
	switch {
	case p == "today" || p == "tonight":
		return today, ""
	case tomorrow.MatchString(p):
		return addDays(today, 1), ""
	case p == "next week":
		return addDays(today, 7), ""
	case p == "next month":
		return addMonths(today, 1), ""
	}
	if m := weekdayDate.FindStringSubmatch(p); m != nil {
		now, _ := time.Parse(time.DateOnly, today)
		n := (slices.Index(weekdayNames, m[2][:3]) - int(now.Weekday()) + 7) % 7
		if m[1] == "next" && n == 0 {
			n = 7
		}
		return addDays(today, n), ""
	}
	if m := spanDate.FindStringSubmatch(p); m != nil {
		return spanDays(m[1], today), ""
	}
	var mon, dom, year string
	if m := monthFirst.FindStringSubmatch(p); m != nil {
		mon, dom, year = m[1], m[2], m[3]
	} else if m := dayFirst.FindStringSubmatch(p); m != nil {
		mon, dom, year = m[2], m[1], m[3]
	}
	if mon != "" {
		m := slices.Index(monthNames, mon[:3]) + 1
		if year != "" {
			return sure(dateOf(atoi(year), m, atoi(dom)))
		}
		return sure(nextOccurrence(m, atoi(dom), today))
	}
	if m := isoDate.FindStringSubmatch(p); m != nil {
		return sure(dateOf(atoi(m[1]), atoi(m[2]), atoi(m[3])))
	}
	if m := numericDate.FindStringSubmatch(p); m != nil {
		return sure(numeric(atoi(m[1]), atoi(m[2]), m[3], today))
	}
	return "", ""
}

// numeric reads "a/b" or "a/b/year", "" when it can't tell.
func numeric(a, b int, year, today string) string {
	if year == "" {
		x, y := nextOccurrence(b, a, today), nextOccurrence(a, b, today)
		if x == "" || (y != "" && y < x) {
			return y
		}
		return x
	}
	y := atoi(year)
	if len(year) <= 2 {
		y += 2000
	}
	limit := addDays(today, 731)
	fits := func(s string) bool { return s >= today && s <= limit }
	dm, md := dateOf(y, b, a), dateOf(y, a, b)
	switch {
	case fits(dm) && (!fits(md) || md == dm):
		return dm
	case fits(md) && !fits(dm):
		return md
	}
	return ""
}
