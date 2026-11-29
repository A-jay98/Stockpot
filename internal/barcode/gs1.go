// Package barcode turns scanned codes into product keys and looks them up:
// household memory (product_barcode), the global Open Food Facts cache
// (barcode_info) and Open Food Facts itself. gs1.go is the parser shared
// (through testdata/gs1.json) with web/src/lib/gs1.ts.
package barcode

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Kinds of code.
const (
	// KindGTIN is a plain EAN-13/8 or UPC-A/E product code.
	KindGTIN = "gtin"
	// KindVariable is an in-store label (UPC-A starting 2, EAN-13 20–29)
	// whose trailing digits carry the price or weight of this one pack.
	KindVariable = "variable"
	// KindGS1 is a GS1 element string or Digital Link carrying a GTIN and
	// possibly a date, weight or lot.
	KindGS1 = "gs1"
	// KindOther is any other text (a QR with a URL, a Code 128 shelf tag).
	KindOther = "other"
)

// StoreLocalPrefix starts the key of a variable-measure label: the item
// part only, which matches household memory and never Open Food Facts.
const StoreLocalPrefix = "store-local:"

// MaxRawLen bounds what a scan may carry.
const MaxRawLen = 512

// maxOtherKey bounds the key of a non-GS1 code.
const maxOtherKey = 200

// Errors from Parse.
var (
	ErrEmpty      = errors.New("empty code")
	ErrTooLong    = errors.New("code too long")
	ErrCheckDigit = errors.New("check digit does not match")
	// ErrInvalid wraps every other reason a code cannot be read.
	ErrInvalid = errors.New("invalid code")
)

// Code is a parsed scan.
type Code struct {
	Raw  string `json:"raw"`
	Kind string `json:"kind"`
	// Key identifies the product in household memory and the OFF cache:
	// a GTIN-14, "store-local:<item part>" or the trimmed text.
	Key string `json:"key"`
	// GTIN is the 14-digit GTIN, when the code carries one.
	GTIN string `json:"gtin,omitempty"`
	// Display is the printed form ("0 68700 11520 5").
	Display    string `json:"display"`
	ExpiresOn  string `json:"expiresOn,omitempty"`  // YYYY-MM-DD
	ExpiryKind string `json:"expiryKind,omitempty"` // use_by | best_before
	Qty        string `json:"qty,omitempty"`        // net weight from AI 310x/320x
	Unit       string `json:"unit,omitempty"`
	Lot        string `json:"lot,omitempty"`
}

// Lookupable reports whether Open Food Facts may know the code.
func (c Code) Lookupable() bool {
	return c.GTIN != "" && c.Kind != KindVariable
}

// Formats a scanner reports (BarcodeDetector names); "" is unknown.
const (
	FormatEAN13 = "ean_13"
	FormatEAN8  = "ean_8"
	FormatUPCA  = "upc_a"
	FormatUPCE  = "upc_e"
)

// Parse reads a scanned value. format is the scanner's symbology name
// (FormatUPCE matters: 8 digits are otherwise EAN-8), or "".
func Parse(raw, format string) (Code, error) {
	if utf8.RuneCountInString(raw) > MaxRawLen {
		return Code{}, ErrTooLong
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return Code{}, ErrEmpty
	}
	c := Code{Raw: raw}
	// Symbology identifiers: ]C1 GS1-128, ]d2 GS1 DataMatrix, ]Q3 GS1 QR, ]e0 DataBar.
	for _, p := range []string{"]C1", "]d2", "]Q3", "]e0", "]J1"} {
		if rest, ok := strings.CutPrefix(s, p); ok {
			return parseElements(c, rest)
		}
	}
	if strings.HasPrefix(s, "]") && len(s) > 3 { // another identifier: drop it
		s = s[3:]
	}
	if strings.HasPrefix(s, "(") {
		return parseElements(c, s)
	}
	if digits(s) {
		upce := len(s) >= 6 && len(s) <= 8
		if format == FormatUPCE && upce {
			return parseUPCE(c, s)
		}
		if format == "" && (len(s) == 6 || len(s) == 7) {
			if code, err := parseUPCE(c, s); err == nil {
				return code, nil
			} // else a short number of some other kind
		}
		switch len(s) {
		case 8, 12, 13, 14:
			return parseGTIN(c, s)
		}
		if len(s) > 16 && strings.HasPrefix(s, "01") && checkOK(s[2:16]) {
			return parseElements(c, s)
		}
	}
	if strings.ContainsRune(s, gs) && len(s) > 2 && isDigit(s[0]) && isDigit(s[1]) {
		return parseElements(c, s)
	}
	if u, err := url.Parse(s); err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Host != "" {
		if code, ok := parseDigitalLink(c, u); ok {
			return code, nil
		}
	}
	c.Kind = KindOther
	c.Key = strings.TrimSpace(truncate(s, maxOtherKey))
	c.Display = c.Key
	return c, nil
}

// gs is the FNC1 separator in transmitted element strings.
const gs = '\x1d'

func isDigit(b byte) bool { return b >= '0' && b <= '9' }

func digits(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		if !isDigit(s[i]) {
			return false
		}
	}
	return true
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

// checkDigit is the GS1 mod-10 check digit of body (all digits but the last).
func checkDigit(body string) byte {
	sum := 0
	for i := range len(body) {
		d := int(body[len(body)-1-i] - '0')
		if i%2 == 0 {
			d *= 3
		}
		sum += d
	}
	return byte('0' + (10-sum%10)%10)
}

func checkOK(s string) bool {
	return len(s) >= 2 && digits(s) && checkDigit(s[:len(s)-1]) == s[len(s)-1]
}

// gtin14 pads an 8/12/13/14-digit GTIN to 14 digits after checking it.
func gtin14(s string) (string, error) {
	if !digits(s) || (len(s) != 8 && len(s) != 12 && len(s) != 13 && len(s) != 14) {
		return "", fmt.Errorf("%w: not a GTIN: %q", ErrInvalid, s)
	}
	if !checkOK(s) {
		return "", ErrCheckDigit
	}
	return strings.Repeat("0", 14-len(s)) + s, nil
}

func parseGTIN(c Code, s string) (Code, error) {
	g, err := gtin14(s)
	if err != nil {
		return Code{}, err
	}
	// EAN-13 starting 0 is a UPC-A; GTIN-14 with indicator 0 is its shorter form.
	printed := s
	switch {
	case len(s) == 14 && s[0] == '0':
		printed = g[1:]
		if printed[0] == '0' {
			printed = printed[1:]
		}
	case len(s) == 13 && s[0] == '0':
		printed = s[1:]
	}
	c.GTIN = g
	c.Key = g
	c.Kind = KindGTIN
	c.Display = display(printed)
	if v, ok := variableKey(printed); ok {
		c.Kind = KindVariable
		c.Key = v
	}
	return c, nil
}

// variableKey is the store-local key of an in-store label: UPC-A
// "2 IIIII PPPPP C" and EAN-13 "2x IIIII VVVVV C" keep their item part.
func variableKey(printed string) (string, bool) {
	switch {
	case len(printed) == 12 && printed[0] == '2':
		return StoreLocalPrefix + printed[:6], true
	case len(printed) == 13 && printed[0] == '2':
		return StoreLocalPrefix + printed[:7], true
	}
	return "", false
}

// display groups digits the way they are printed under the bars.
func display(p string) string {
	switch len(p) {
	case 12: // UPC-A
		return p[:1] + " " + p[1:6] + " " + p[6:11] + " " + p[11:]
	case 13: // EAN-13
		return p[:1] + " " + p[1:7] + " " + p[7:]
	case 8: // EAN-8
		return p[:4] + " " + p[4:]
	}
	return p
}

// parseUPCE expands UPC-E (6 digits, 7 with the number system, 8 with the
// check digit) to UPC-A.
func parseUPCE(c Code, s string) (Code, error) {
	ns, check := byte('0'), byte(0)
	switch len(s) {
	case 6:
	case 7:
		ns, s = s[0], s[1:]
	case 8:
		ns, check, s = s[0], s[7], s[1:7]
	default:
		return Code{}, fmt.Errorf("%w: not a UPC-E: %q", ErrInvalid, s)
	}
	if ns != '0' && ns != '1' {
		return Code{}, fmt.Errorf("%w: UPC-E number system %c", ErrInvalid, ns)
	}
	var body string
	switch d := s[5]; {
	case d <= '2':
		body = s[:2] + string(d) + "0000" + s[2:5]
	case d == '3':
		body = s[:3] + "00000" + s[3:5]
	case d == '4':
		body = s[:4] + "00000" + s[4:5]
	default:
		body = s[:5] + "0000" + string(d)
	}
	body = string(ns) + body
	cd := checkDigit(body)
	if check != 0 && check != cd {
		return Code{}, ErrCheckDigit
	}
	g, err := parseGTIN(c, body+string(cd))
	if err != nil {
		return Code{}, err
	}
	g.Display = string(ns) + s + string(cd)
	return g, nil
}

// aiSpec is an application identifier's data length: fixed, or variable up
// to max (terminated by FNC1 or the end).
type aiSpec struct {
	fixed int
	max   int
}

// aiLength returns the AI at the start of s and its data spec.
func aiLength(s string) (string, aiSpec, bool) {
	if len(s) < 2 || !isDigit(s[0]) || !isDigit(s[1]) {
		return "", aiSpec{}, false
	}
	two := s[:2]
	switch two {
	case "00":
		return two, aiSpec{fixed: 18}, true
	case "01", "02", "03":
		return two, aiSpec{fixed: 14}, true
	case "11", "12", "13", "15", "16", "17":
		return two, aiSpec{fixed: 6}, true
	case "20":
		return two, aiSpec{fixed: 2}, true
	case "10", "21", "22":
		return two, aiSpec{max: 20}, true
	case "30", "37":
		return two, aiSpec{max: 8}, true
	case "90", "91", "92", "93", "94", "95", "96", "97", "98", "99":
		return two, aiSpec{max: 90}, true
	}
	if len(s) < 4 || !digits(s[:4]) {
		return "", aiSpec{}, false
	}
	switch s[0] {
	case '3':
		if s[1] >= '1' && s[1] <= '6' { // 31nn–36nn measures
			return s[:4], aiSpec{fixed: 6}, true
		}
		if s[1] == '9' {
			return s[:4], aiSpec{max: 18}, true
		}
	case '2':
		if s[1] == '4' || s[1] == '5' {
			return s[:3], aiSpec{max: 30}, true
		}
	case '4':
		if s[1] == '1' {
			return s[:3], aiSpec{fixed: 13}, true
		}
		return s[:3], aiSpec{max: 30}, true
	case '7', '8':
		return s[:4], aiSpec{max: 30}, true
	}
	return "", aiSpec{}, false
}

// parseElements reads a GS1 element string, either transmitted (FNC1 =
// GS) or human readable ("(01)…(17)…").
func parseElements(c Code, s string) (Code, error) {
	fields := map[string]string{}
	if strings.HasPrefix(s, "(") {
		for s != "" {
			if s[0] != '(' {
				break
			}
			end := strings.IndexByte(s, ')')
			if end < 0 {
				break
			}
			ai := s[1:end]
			s = s[end+1:]
			next := strings.IndexByte(s, '(')
			if next < 0 {
				next = len(s)
			}
			fields[ai] = s[:next]
			s = s[next:]
		}
	} else {
		s = strings.TrimLeft(s, string(gs))
		for s != "" {
			ai, spec, ok := aiLength(s)
			if !ok {
				break
			}
			s = s[len(ai):]
			var v string
			if spec.fixed > 0 {
				if len(s) < spec.fixed {
					break
				}
				v, s = s[:spec.fixed], s[spec.fixed:]
			} else {
				end := strings.IndexRune(s, gs)
				if end < 0 {
					end = len(s)
				}
				if end > spec.max {
					end = spec.max
				}
				v, s = s[:end], s[end:]
			}
			fields[ai] = v
			s = strings.TrimLeft(s, string(gs))
		}
	}
	return fromFields(c, fields)
}

// fromFields builds a code from AI → value pairs.
func fromFields(c Code, fields map[string]string) (Code, error) {
	g, ok := fields["01"]
	if !ok {
		g, ok = fields["02"] // contained trade item
	}
	if !ok {
		return Code{}, fmt.Errorf("%w: no GTIN in element string", ErrInvalid)
	}
	gt, err := gtin14(g)
	if err != nil {
		return Code{}, err
	}
	c.Kind = KindGS1
	c.GTIN = gt
	c.Key = gt
	c.Display = "(01) " + gt
	for _, d := range []struct{ ai, kind string }{{"17", "use_by"}, {"15", "best_before"}, {"16", "best_before"}} {
		if v, ok := fields[d.ai]; ok {
			if day, ok := gs1Date(v); ok {
				c.ExpiresOn, c.ExpiryKind = day, d.kind
				break
			}
		}
	}
	for ai, v := range fields {
		if len(ai) != 4 || (ai[:3] != "310" && ai[:3] != "320") {
			continue
		}
		if q, ok := measure(v, ai[3]); ok {
			c.Qty = q
			c.Unit = "kg"
			if ai[:3] == "320" {
				c.Unit = "lb"
			}
			break
		}
	}
	if lot, ok := fields["10"]; ok {
		c.Lot = lot
	}
	return c, nil
}

// gs1Date reads YYMMDD (DD 00 = last day of the month). Years are 20YY.
func gs1Date(v string) (string, bool) {
	if len(v) != 6 || !digits(v) {
		return "", false
	}
	y, _ := strconv.Atoi(v[:2])
	m, _ := strconv.Atoi(v[2:4])
	d, _ := strconv.Atoi(v[4:])
	if m < 1 || m > 12 {
		return "", false
	}
	year := 2000 + y
	last := time.Date(year, time.Month(m)+1, 0, 0, 0, 0, 0, time.UTC).Day()
	if d == 0 {
		d = last
	}
	if d > last {
		return "", false
	}
	return fmt.Sprintf("%04d-%02d-%02d", year, m, d), true
}

// measure reads a 6-digit AI 31nn value with decimals places.
func measure(v string, decimals byte) (string, bool) {
	if len(v) != 6 || !digits(v) || !isDigit(decimals) || decimals > '5' {
		return "", false
	}
	n := int(decimals - '0')
	whole := strings.TrimLeft(v[:6-n], "0")
	if whole == "" {
		whole = "0"
	}
	frac := strings.TrimRight(v[6-n:], "0")
	if whole == "0" && frac == "" {
		return "", false
	}
	if frac == "" {
		return whole, true
	}
	return whole + "." + frac, true
}

// parseDigitalLink reads a GS1 Digital Link URI: path /01/<gtin>[/10/<lot>…]
// (after any prefix path) and AIs in the query (?17=YYMMDD&3103=…).
func parseDigitalLink(c Code, u *url.URL) (Code, bool) {
	segs := strings.Split(strings.Trim(u.EscapedPath(), "/"), "/")
	fields := map[string]string{}
	found := -1
	for i := 0; i+1 < len(segs); i++ {
		if segs[i] == "01" && digits(segs[i+1]) {
			found = i
			break
		}
	}
	if found < 0 {
		return Code{}, false
	}
	for i := found; i+1 < len(segs); i += 2 {
		v, err := url.PathUnescape(segs[i+1])
		if err != nil || !digits(segs[i]) {
			break
		}
		fields[segs[i]] = v
	}
	for k, vs := range u.Query() {
		if digits(k) && len(vs) > 0 {
			if _, ok := fields[k]; !ok {
				fields[k] = vs[0]
			}
		}
	}
	code, err := fromFields(c, fields)
	if err != nil {
		return Code{}, false
	}
	return code, true
}

// CleanManual normalizes a code typed by hand: spaces and dashes go.
func CleanManual(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || r == '-' {
			return -1
		}
		return r
	}, s)
}

// quantityText matches an OFF quantity like "2 L", "540 mL", "1,5 kg",
// optionally followed by the ℮ estimated sign.
var quantityText = regexp.MustCompile(`(?i)^\s*(\d+(?:[.,]\d+)?)\s*(kg|g|mg|ml|cl|dl|l|lb|lbs|oz|fl\.? ?oz)\s*(?:e|℮)?\s*$`)

// ParseQuantityText reads a single package size into a quantity and a
// Stockpot unit code; multipacks and counts return "", "".
func ParseQuantityText(s string) (string, string) {
	m := quantityText.FindStringSubmatch(s)
	if m == nil {
		return "", ""
	}
	q := strings.ReplaceAll(m[1], ",", ".")
	unit := strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(m[2], ".", ""), " ", ""))
	switch unit {
	case "lbs":
		unit = "lb"
	case "floz":
		unit = "fl_oz"
	case "cl", "dl", "mg":
		return "", "" // rare on Canadian packs; not worth a conversion here
	}
	return q, unit
}
