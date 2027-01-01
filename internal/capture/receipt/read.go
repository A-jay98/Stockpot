package receipt

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/a-jay98/stockpot/internal/blob"
	"github.com/a-jay98/stockpot/internal/llm"
	"github.com/a-jay98/stockpot/internal/units"
)

// lineUnits are the units the reader may give: capture units by code ("" is
// a plain count or no amount).
var lineUnits = []string{"", "g", "kg", "lb", "oz", "ml", "l", "ea", "pack", "bag", "can", "jar", "bottle", "box", "bunch", "head", "tub", "carton"}

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

var readSchema = json.RawMessage(`{"type":"object","additionalProperties":false,
 "required":["is_receipt","store","purchased_at","currency","lines","total_cents"],
 "properties":{
  "is_receipt":{"type":"boolean"},
  "store":{"type":"string"},
  "purchased_at":{"type":"string"},
  "currency":{"type":"string"},
  "total_cents":{"type":"integer"},
  "lines":{"type":"array","items":{"type":"object","additionalProperties":false,
   "required":["raw","item_no","name","qty","unit","count","price_cents","kind"],
   "properties":{
    "raw":{"type":"string"},
    "item_no":{"type":"string"},
    "name":{"type":"string"},
    "qty":{"type":"string"},
    "unit":{"type":"string","enum":` + mustJSON(lineUnits) + `},
    "count":{"type":"integer"},
    "price_cents":{"type":"integer"},
    "kind":{"type":"string","enum":["food","not_food","unclear"]}}}}}}`)

const readRules = `Rules:
- is_receipt: false when this is not a shop receipt (then leave everything else empty).
- store: the store or chain name as printed at the top ("NO FRILLS", "Costco Wholesale"), "" if not printed.
- purchased_at: the purchase date as YYYY-MM-DD, "" if not printed. Canadian receipts print dates as MM/DD/YY, DD/MM/YY or YY/MM/DD: pick the reading that is a recent past date.
- currency: ISO code, usually CAD.
- lines: one entry per purchased item line, top to bottom, in the order printed.
  - raw: the item text exactly as printed, abbreviations and all, without the price, item code or tax flag ("PC BLK BEANS 540ML").
  - item_no: the store's item number printed on the item's line, digits only, "" if none. For money off it is the number of the item it is for ("0000123456 / 654321" → "654321", "TPD/654321" → "654321").
  - name: a plain product name a person would write, abbreviations expanded, brand left out, in English ("Black beans, canned"). French items get their English name ("Lait 2%" is "Milk 2%"). "" when you can't tell what it is.
  - qty and unit: the size or weight bought ("540ML" → qty "540", unit "ml"; "1.234 kg @ $8.80/kg" → "1.234", "kg"; "12CT" eggs → "12", "ea"); qty "" and unit "" when not shown. qty is a plain decimal with a dot.
  - count: how many of the item ("2 @ 1.99" → 2), else 1. Fold the "2 @" and weight lines into the item they belong to; they are not lines of their own.
  - price_cents: the line's price in cents (negative for money off), 0 if none.
  - kind: food for food and drink; not_food for anything else: bag fees, deposits and eco fees, discounts and coupons, non-food products (soap, paper towels, batteries); unclear when the line can't be read.
- Items bought several times are printed several times: give every printed line its own entry, never merge them.
- Money off printed under an item without a name, only numbers ("0000123456 / 654321  2.50-", coupon number / item number), is a discount on the item above: its own entry right after that item, raw as printed without the price, name "Discount", negative price_cents, kind not_food.
- Keep every discount where it is printed, right after its item. Never collect discounts at the end.
- Leave out subtotal, tax, total, payment, change, card, approval and loyalty lines entirely.
- Never output card numbers, account or member numbers, approval codes or loyalty IDs, in any field.
- total_cents: the receipt's total in cents, 0 if not visible.
Reply with JSON only.`

const visionSystem = `You read photos of a grocery receipt for a household kitchen app in Canada. The photos are parts of the same receipt, top to bottom; a line repeated where two photos overlap counts once.
` + readRules

const textSystem = `You read the text of a grocery receipt, from OCR on a photo, for a household kitchen app in Canada. OCR makes mistakes (0/O, 1/l, 5/S, split or merged lines): fix them from context, such as the same item or price printed clearly on another line.
` + readRules

// photo is a receipt photo for the vision model.
type photo struct {
	Ref  blob.Ref
	MIME string
}

func (s *Service) readVision(ctx context.Context, photos []photo, prio llm.Priority) (Receipt, error) {
	msg := llm.Message{Role: llm.RoleUser, Text: "The receipt photos, top to bottom:"}
	for _, p := range photos {
		msg.Images = append(msg.Images, llm.Image{Ref: p.Ref, MIME: p.MIME})
	}
	resp, err := s.complete(ctx, StepRead, llm.Request{
		Ask:     fmt.Sprintf("Read this receipt (%d photo(s))", len(photos)),
		Feature: FeatureVision, Schema: readSchema, SchemaName: "receipt", Priority: prio, MaxTokens: 8192,
		Messages: []llm.Message{{Role: llm.RoleSystem, Text: visionSystem}, msg},
		Check:    checkReceipt,
		Sanitize: dropPayment,
	})
	if err != nil {
		return Receipt{}, err
	}
	return decodeReceipt(resp.JSON)
}

func (s *Service) readText(ctx context.Context, text string, prio llm.Priority) (Receipt, error) {
	resp, err := s.complete(ctx, StepReadText, llm.Request{
		Ask:     "Read this receipt from its scanned text",
		Feature: FeatureText, Schema: readSchema, SchemaName: "receipt", Priority: prio, MaxTokens: 8192,
		Messages: []llm.Message{
			{Role: llm.RoleSystem, Text: textSystem},
			{Role: llm.RoleUser, Text: "The receipt text:\n\n" + text},
		},
		Check:    checkReceipt,
		Sanitize: dropPayment,
	})
	if err != nil {
		return Receipt{}, err
	}
	return decodeReceipt(resp.JSON)
}

// checkReceipt refuses a reply whose lines carry nothing to show, so it is
// neither cached nor used (the next provider or the fallback is tried).
func checkReceipt(raw json.RawMessage) error {
	r, err := decodeReceipt(raw)
	if err != nil {
		return err
	}
	for _, l := range r.Lines {
		if r.IsReceipt && strings.TrimSpace(l.Raw) == "" && strings.TrimSpace(l.Name) == "" {
			return errors.New("a line has neither raw text nor a name")
		}
	}
	return nil
}

// dropPayment removes payment and loyalty data from a reply before the router
// caches it or it is logged (the prompt forbids it; this is the guarantee).
// The rest of the reply is kept as the model sent it.
func dropPayment(raw json.RawMessage) json.RawMessage {
	var r map[string]json.RawMessage
	if json.Unmarshal(raw, &r) != nil {
		return raw
	}
	text := func(v json.RawMessage) string {
		var s string
		_ = json.Unmarshal(v, &s)
		return s
	}
	if IsPayment(text(r["store"])) {
		r["store"] = json.RawMessage(`""`)
	}
	var lines []map[string]json.RawMessage
	if json.Unmarshal(r["lines"], &lines) == nil {
		kept := make([]map[string]json.RawMessage, 0, len(lines))
		for _, l := range lines {
			if IsPayment(text(l["raw"])) || IsPayment(text(l["name"])) {
				continue
			}
			if IsPayment(text(l["item_no"])) {
				l["item_no"] = json.RawMessage(`""`)
			}
			kept = append(kept, l)
		}
		if b, err := json.Marshal(kept); err == nil {
			r["lines"] = b
		}
	}
	b, err := json.Marshal(r)
	if err != nil {
		return raw
	}
	return b
}

func decodeReceipt(raw json.RawMessage) (Receipt, error) {
	var r Receipt
	if err := json.Unmarshal(raw, &r); err != nil {
		return r, fmt.Errorf("%w: %w", llm.ErrBadOutput, err)
	}
	return r, nil
}

// limits on what is stored from a read.
const (
	maxLines = 150
	maxRaw   = 300
	maxName  = 200
)

// scrub makes a read safe to store: payment and loyalty lines dropped (the
// prompt forbids them; this is the guarantee), fields trimmed and checked,
// amounts normalized, and dates that aren't dates cleared.
func scrub(r Receipt, now time.Time) Receipt {
	out := r
	out.Lines = nil
	out.Store = clip(strings.TrimSpace(r.Store), 120)
	if IsPayment(out.Store) {
		out.Store = ""
	}
	if t, err := time.Parse(time.DateOnly, strings.TrimSpace(r.PurchasedAt)); err != nil || t.After(now.Add(36*time.Hour)) || now.Sub(t) > 366*24*time.Hour {
		out.PurchasedAt = ""
	}
	if r.TotalCents < 0 || r.TotalCents > 100_000_00 {
		out.TotalCents = 0
	}
	for _, l := range r.Lines {
		if IsPayment(l.Raw) || IsPayment(l.Name) {
			continue
		}
		l.Raw, l.Name = clip(strings.TrimSpace(l.Raw), maxRaw), clip(strings.TrimSpace(l.Name), maxName)
		if l.Raw == "" && l.Name == "" {
			continue
		}
		if l.Raw == "" {
			l.Raw = l.Name
		}
		if l.ItemNo = strings.TrimSpace(l.ItemNo); !itemNo.MatchString(l.ItemNo) {
			l.ItemNo = ""
		}
		if q, err := units.ParseQuantity(strings.ReplaceAll(l.Qty, ",", ".")); err == nil && q != "0" {
			l.Qty = q
		} else {
			l.Qty = ""
		}
		if l.Unit != "" && !units.Valid(l.Unit) {
			l.Unit = ""
		}
		if l.Qty == "" {
			l.Unit = ""
		}
		if l.Count < 1 || l.Count > 100 {
			l.Count = 1
		}
		if l.PriceCents < -1_000_000 || l.PriceCents > 1_000_000 {
			l.PriceCents = 0
		}
		switch l.Kind {
		case KindFood, KindNotFood, KindUnclear:
		default:
			l.Kind = KindUnclear
		}
		out.Lines = append(out.Lines, l)
		if len(out.Lines) == maxLines {
			break
		}
	}
	return out
}

func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// redact drops payment and loyalty lines from OCR text before it is logged
// or sent to a text model.
func redact(text string) string {
	var b strings.Builder
	for _, line := range strings.Split(text, "\n") {
		if IsPayment(line) {
			continue
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return strings.TrimSpace(b.String())
}
