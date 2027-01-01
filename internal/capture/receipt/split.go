package receipt

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Receipt is a read receipt: what the vision or text LLM returns (strict
// schema, snake_case) and what the rule-based splitter builds from OCR text.
type Receipt struct {
	IsReceipt   bool   `json:"is_receipt"`
	Store       string `json:"store"`
	PurchasedAt string `json:"purchased_at"` // YYYY-MM-DD, "" when not printed
	Currency    string `json:"currency"`
	Lines       []Line `json:"lines"`
	TotalCents  int    `json:"total_cents"`
}

// Line is one item line of a receipt.
type Line struct {
	// Raw is the line as printed, without its price.
	Raw string `json:"raw"`
	// ItemNo is the store's item number printed with the item; on money off,
	// that of the item it is for. Only used to place discounts, never stored.
	ItemNo string `json:"item_no,omitempty"`
	// Name is the plain product name, abbreviations expanded.
	Name       string `json:"name"`
	Qty        string `json:"qty"`
	Unit       string `json:"unit"`
	Count      int    `json:"count"`
	PriceCents int    `json:"price_cents"`
	Kind       string `json:"kind"` // food | not_food | unclear
}

// Line kinds.
const (
	KindFood    = "food"
	KindNotFood = "not_food"
	KindUnclear = "unclear"
)

var (
	// trailingPrice is a price at the end of a line, maybe negative
	// (discount) and maybe followed by a tax-class flag.
	trailingPrice = regexp.MustCompile(`(?i)\s*(-)?\$?\s?(\d{1,5}[.,]\d{2})\s*(-)?(?:\s+[A-Z]{1,4})?\s*$`)
	// weightLine: "1.234 kg @ $8.80/kg 10.86" (the price is the item's).
	weightLine = regexp.MustCompile(`(?i)^(\d+[.,]\d+)\s*(kg|lb)s?\s*@\s*\$?\s?(\d+[.,]\d{2})\s*\$?\s*/\s*(kg|lb)`)
	// itemDiscount is Costco's money off, printed under the item as coupon
	// number / item number: "0000123456 / 654321 2.50-".
	itemDiscount = regexp.MustCompile(`^\W*\d{5,}\s*[/|\\]\s*\d{4,}\b`)
	// multiLine: "2 @ 1.99" or "2 @ 2/$5.00".
	multiLine = regexp.MustCompile(`^(\d{1,2})\s*@\s*(?:\d+\s*/\s*)?\$?\s?\d+[.,]\d{2}`)
	dateRe    = regexp.MustCompile(`\b(\d{1,4})[/.-](\d{1,2})[/.-](\d{2,4})\b`)
	letters   = regexp.MustCompile(`\p{L}{2,}`)
	// grandTotal is the TOTAL line itself (not SUBTOTAL or TOTAL TAX).
	grandTotal = regexp.MustCompile(`^[\s*]*(?:GRAND\s+)?TOTAL\b(?:\s+(?:DUE|À PAYER|A PAYER))?\s*\$?\s?\d`)
)

// Words that make a line a receipt total or tax (not a line at all), money
// off or a fee (a not-food line), or payment and loyalty data (dropped and
// never stored). Matched as whole words on the upper-cased line.
var (
	totalWords = wordSet(`SUBTOTAL`, `SUB TOTAL`, `SOUS-TOTAL`, `SOUS TOTAL`, `TOTAL`, `TAX`, `TAXES`, `HST`, `GST`, `PST`, `QST`, `TPS`, `TVQ`,
		`BALANCE`, `AMOUNT DUE`, `MONTANT`, `ITEMS SOLD`, `NUMBER OF ITEMS`, `ARTICLES`, `TOTAL NUMBER OF ITEMS SOLD`)
	feeWords = wordSet(`BAG`, `BAGS`, `SAC`, `SACS`, `DEPOSIT`, `DEP`, `CONSIGNE`, `ECO FEE`, `ENV FEE`, `ENVIRO`, `RECYCLING`, `DISCOUNT`,
		`RABAIS`, `COUPON`, `SAVINGS`, `INSTANT SAVINGS`, `ECONOMIES`, `ÉCONOMIES`, `PRICE MATCH`, `TPD`, `MULTI BUY`, `REDUCTION`)
	paymentWords = wordSet(`VISA`, `MASTERCARD`, `MASTER CARD`, `MC`, `AMEX`, `AMERICAN EXPRESS`, `DEBIT`, `DÉBIT`, `INTERAC`, `CREDIT`, `CRÉDIT`,
		`CARD`, `CARTE`, `CARD NUMBER`, `AUTH`, `AUTH CODE`, `APPROVED`, `APPROUVÉ`, `APPROUVE`, `ACCOUNT`, `ACCT`, `CHANGE`, `CASH`,
		`MONNAIE`, `COMPTANT`, `OPTIMUM`, `PC OPTIMUM`, `POINTS`, `MEMBER`, `MEMBRE`, `MEMBERSHIP`, `LOYALTY`, `REWARDS`, `AID`, `TVR`,
		`TERMINAL`, `TERM`, `SEQ`, `INVOICE`, `REFERENCE`, `REF`, `TENDER`, `PAYMENT`, `PAIEMENT`, `TRANS`, `TRANSACTION`, `CUSTOMER COPY`,
		`COPIE CLIENT`, `CONTACTLESS`, `SANS CONTACT`, `SCENE`, `AIR MILES`)
	// cardNumber is a masked card or loyalty number, or a long digit run no
	// barcode has.
	cardNumber = regexp.MustCompile(`[*Xx•#]{4,}[\s-]*\d{2,4}|\b\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{1,7}\b|\b\d{14,19}\b`)
)

func wordSet(words ...string) *regexp.Regexp {
	for i, w := range words {
		words[i] = strings.ReplaceAll(regexp.QuoteMeta(w), ` `, `[\s-]+`)
	}
	return regexp.MustCompile(`(?:^|[^\p{L}\p{N}])(?:` + strings.Join(words, "|") + `)(?:$|[^\p{L}\p{N}])`)
}

// IsPayment reports whether a line looks like payment or loyalty data
// (card brands, masked numbers, approval codes, member numbers). Such lines
// are never stored or sent to an LLM.
func IsPayment(s string) bool {
	if cardNumber.MatchString(s) {
		return true
	}
	return paymentWords.MatchString(strings.ToUpper(s))
}

func isTotal(up string) bool { return totalWords.MatchString(up) }
func isFee(up string) bool   { return feeWords.MatchString(up) }

func cents(s string) int {
	f, err := strconv.ParseFloat(strings.ReplaceAll(s, ",", "."), 64)
	if err != nil {
		return 0
	}
	return int(math.Round(f * 100))
}

// Split reads OCR text line by line into a receipt without an LLM: the store
// from the header, the date, item lines with their price (weights and
// multiples from the line below folded in), fees and discounts as not-food
// lines, and the total. Payment lines are dropped. now picks the reading of
// an ambiguous date.
func Split(text string, now time.Time) Receipt {
	r := Receipt{IsReceipt: true, Currency: "CAD"}
	var header []string
	var cur *Line // the last item line, which a weight or multiple line below completes
	var pending string
	started, ended := false, false
	add := func(l Line) {
		r.Lines = append(r.Lines, l)
		cur = &r.Lines[len(r.Lines)-1]
	}
	for _, rawLine := range strings.Split(text, "\n") {
		s := strings.Join(strings.Fields(rawLine), " ")
		if s == "" {
			continue
		}
		if r.PurchasedAt == "" {
			r.PurchasedAt = findDate(s, now)
		}
		if IsPayment(s) {
			pending = ""
			continue
		}
		up := strings.ToUpper(s)
		if ended {
			continue
		}
		if isTotal(up) {
			if m := trailingPrice.FindStringSubmatch(s); m != nil && grandTotal.MatchString(up) {
				r.TotalCents = cents(m[2])
				ended = true // payment follows the total
			}
			pending = ""
			continue
		}
		if m := weightLine.FindStringSubmatch(s); m != nil {
			price := trailingPrice.FindStringSubmatch(strings.TrimPrefix(s, m[0]))
			if pending != "" {
				add(lineOf(pending))
				pending = ""
			}
			if cur != nil && cur.Qty == "" {
				cur.Qty, cur.Unit = strings.ReplaceAll(m[1], ",", "."), strings.ToLower(m[2])
				if price != nil && cur.PriceCents == 0 {
					cur.PriceCents = cents(price[2])
				}
			}
			continue
		}
		if m := multiLine.FindStringSubmatch(s); m != nil {
			if cur != nil {
				if n, err := strconv.Atoi(m[1]); err == nil && n > 1 {
					cur.Count = n
				}
			}
			continue
		}
		m := trailingPrice.FindStringSubmatchIndex(s)
		if m == nil {
			if started && letters.MatchString(s) {
				pending = s // a name whose price comes on the next line
			} else if !started && len(header) < 8 {
				header = append(header, s)
			}
			continue
		}
		price := cents(s[m[4]:m[5]])
		neg := m[2] >= 0 || m[6] >= 0
		text := strings.TrimSpace(s[:m[0]])
		if itemDiscount.MatchString(text) { // the minus is easily lost in OCR
			pending = ""
			add(Line{Raw: text, ItemNo: discountFor(text), Name: "Discount", Count: 1, PriceCents: -price, Kind: KindNotFood})
			continue
		}
		if text == "" || !letters.MatchString(text) {
			// A price on its own line belongs to the name above it.
			if pending != "" {
				l := lineOf(pending)
				l.PriceCents = price
				add(l)
				pending = ""
			}
			continue
		}
		pending = ""
		started = true
		l := lineOf(text)
		l.PriceCents = price
		if neg {
			l.PriceCents = -price
			l.Kind = KindNotFood
		}
		add(l)
	}
	r.Store = brandIn(header)
	if r.Store == "" && len(header) > 0 {
		r.Store = header[0]
	}
	return r
}

// lineOf is an item line from its printed text: fees are not food, a name
// the dictionary can't make anything of is unclear.
func lineOf(text string) Line {
	l := Line{ItemNo: itemNoOf(text), Count: 1, Kind: KindFood}
	text = cleanRaw(text)
	l.Raw = text
	if isFee(strings.ToUpper(text)) {
		l.Kind = KindNotFood
		return l
	}
	e := Expand(text)
	l.Name, l.Qty, l.Unit = e.Name, e.Qty, e.Unit
	if e.Count > 1 {
		l.Count = e.Count
	}
	if len([]rune(strings.ReplaceAll(e.Name, " ", ""))) < 3 {
		l.Kind, l.Name = KindUnclear, ""
	}
	return l
}

// findDate finds a purchase date in s. Of the readings of an ambiguous date
// (11/12/24) it takes the latest one not after now.
func findDate(s string, now time.Time) string {
	m := dateRe.FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	a, _ := strconv.Atoi(m[1])
	b, _ := strconv.Atoi(m[2])
	c, _ := strconv.Atoi(m[3])
	year := func(y int) int {
		if y < 100 {
			return 2000 + y
		}
		return y
	}
	var cands []time.Time
	try := func(y, mo, d int) {
		if mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100 {
			return
		}
		t := time.Date(y, time.Month(mo), d, 0, 0, 0, 0, time.UTC)
		if t.Day() != d { // 31 April
			return
		}
		cands = append(cands, t)
	}
	if len(m[1]) == 4 {
		try(a, b, c)
	} else {
		try(year(c), a, b) // M/D/Y
		try(year(c), b, a) // D/M/Y
		if len(m[3]) == 2 {
			try(year(a), b, c) // Y/M/D
		}
	}
	limit := now.Add(36 * time.Hour)
	var best time.Time
	for _, t := range cands {
		if t.After(limit) || now.Sub(t) > 366*24*time.Hour {
			continue
		}
		if t.After(best) {
			best = t
		}
	}
	if best.IsZero() {
		return ""
	}
	return best.Format(time.DateOnly)
}

// cleanRaw drops what a chain prints around the item text: item codes
// before or after it, Costco's tax letter ("E 1234567 …") and the tax-class
// flag at the end ("… HMRJ").
func cleanRaw(text string) string {
	toks := strings.Fields(text)
	if len(toks) > 2 && len(toks[0]) == 1 && codeTok.MatchString(toks[1]) {
		toks = toks[1:]
	}
	for len(toks) > 1 && codeTok.MatchString(toks[0]) {
		toks = toks[1:]
	}
	for len(toks) > 1 {
		last := toks[len(toks)-1]
		if codeTok.MatchString(last) || taxFlag.MatchString(last) {
			toks = toks[:len(toks)-1]
			continue
		}
		break
	}
	return strings.Join(toks, " ")
}
