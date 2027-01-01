package publicapi

import (
	"context"
	"encoding/base64"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/capture/text"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/inventory"
)

// StockItem is an item in the Kitchen. Nil: not set.
type StockItem struct {
	ID         uuid.UUID
	Name       string
	AmountKind string // exact, portions or level
	Amount     *string
	Unit       *string
	Portions   *int
	Level      *string
	Low        bool
	Place      *string // the kind of Location
	Location   *string
	ExpiresOn  *time.Time
	ExpiryKind *string
	OpenedOn   *time.Time
}

// KitchenQuery narrows a read of the Kitchen. Zero values don't.
type KitchenQuery struct {
	Search        string
	Place         string
	ExpiresWithin *int // days; what has expired counts
	Low           *bool
	Limit         int
	Cursor        string // KitchenPage.Next of the page before
}

// KitchenPage is one page of the Kitchen.
type KitchenPage struct {
	Items []StockItem
	Next  string // "" on the last page
}

// Kitchen lists what the household has, by expiry date, then what has none.
func (s *Service) Kitchen(ctx context.Context, q KitchenQuery) (KitchenPage, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return KitchenPage{}, err
	}
	if strings.ContainsRune(q.Search, 0) || !utf8.ValidString(q.Search) { // Postgres has no such text
		return KitchenPage{}, commands.Invalid("q has a character that can't be searched")
	}
	afterDate, afterID, err := readCursor(q.Cursor)
	if err != nil {
		return KitchenPage{}, err
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT s.id, p.name, s.amount_kind, trim_scale(s.quantity)::text, s.unit, s.portions, s.level, s.low,
			l.kind, l.name, s.expires_on, s.expiry_kind, s.opened_on
		FROM stock_item s
		JOIN product p ON p.id = s.product_id
		LEFT JOIN location l ON l.id = s.location_id AND l.deleted_at IS NULL
		LEFT JOIN ingredient i ON i.id = p.ingredient_id
		WHERE s.household_id = $1 AND s.deleted_at IS NULL
			AND (s.amount_kind <> 'exact' OR s.quantity IS NULL OR s.quantity > 0) AND (s.amount_kind <> 'portions' OR s.portions > 0)
			AND ($2 = '' OR strpos(immutable_unaccent(lower(concat_ws(' ', p.name, p.brand, i.name))), immutable_unaccent(lower($2))) > 0)
			AND ($3 = '' OR l.kind = $3)
			AND ($4::int IS NULL OR s.expires_on <= $5::date + $4)
			AND ($6::boolean IS NULL OR s.low = $6)
			AND ($7::uuid IS NULL OR (coalesce(s.expires_on, 'infinity'), s.id) > ($8::date, $7))
		ORDER BY coalesce(s.expires_on, 'infinity'), s.id
		LIMIT $9`, hh, strings.TrimSpace(q.Search), q.Place, q.ExpiresWithin, today(), q.Low, afterID, afterDate, q.Limit+1)
	if err != nil {
		return KitchenPage{}, err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[StockItem])
	if err != nil {
		return KitchenPage{}, err
	}
	page := KitchenPage{Items: items}
	if len(items) > q.Limit {
		page.Items = items[:q.Limit]
		page.Next = cursorAt(page.Items[q.Limit-1])
	}
	return page, nil
}

const noDate = "infinity"

// cursorAt is the place in the order right after i, opaque to callers.
func cursorAt(i StockItem) string {
	date := noDate
	if i.ExpiresOn != nil {
		date = i.ExpiresOn.Format(time.DateOnly)
	}
	return base64.RawURLEncoding.EncodeToString([]byte(date + " " + i.ID.String()))
}

func readCursor(c string) (date *string, id *uuid.UUID, err error) {
	if c == "" {
		return nil, nil, nil
	}
	bad := commands.Invalid("this cursor isn't one from next_cursor")
	raw, err := base64.RawURLEncoding.DecodeString(c)
	if err != nil {
		return nil, nil, bad
	}
	d, rest, _ := strings.Cut(string(raw), " ")
	if t, err := time.Parse(time.DateOnly, d); d != noDate && (err != nil || t.Year() < 1) {
		return nil, nil, bad
	}
	u, err := uuid.Parse(rest)
	if err != nil {
		return nil, nil, bad
	}
	return &d, &u, nil
}

// NewStock is food to add. Empty: not given.
type NewStock struct {
	Name      string `json:"name"`
	Amount    string `json:"amount,omitempty"`
	Unit      string `json:"unit,omitempty"`
	Place     string `json:"place,omitempty"`      // a kind of location
	ExpiresOn string `json:"expires_on,omitempty"` // YYYY-MM-DD

	// Only from text.
	expiryKind string
	level      string
}

// KitchenAddition is what to add: Text or Items.
type KitchenAddition struct {
	Text  *string    `json:"text,omitempty"`
	Items []NewStock `json:"items,omitempty"`
}

// KitchenAdditionResult is what was added.
type KitchenAdditionResult struct {
	Items []AddedItem `json:"items"`
}

// Say is the result as something to speak.
func (r KitchenAdditionResult) Say() string {
	return "Added " + speakList(names(r.Items)) + " to the kitchen."
}

// AddToKitchen adds food, all or none, as the app's add does.
func (s *Service) AddToKitchen(ctx context.Context, key string, in KitchenAddition) (KitchenAdditionResult, error) {
	items, err := itemsOf(ctx, s, in.Text, in.Items, func(i text.Item) NewStock {
		amount, unit := readAmount(i)
		n := NewStock{Name: i.Name, Amount: amount, Unit: unit, Place: i.Location, level: i.Level}
		if plausible(i.ExpiresOn) {
			n.ExpiresOn, n.expiryKind = i.ExpiresOn, i.ExpiryKind
		}
		return n
	})
	if err != nil {
		return KitchenAdditionResult{}, err
	}
	return do(ctx, s, key, "api.kitchen.add", in, itemNames(items, func(i NewStock) string { return i.Name }), func(ctx context.Context, tx pgx.Tx, w writer) (KitchenAdditionResult, error) {
		return w.addToKitchen(ctx, tx, items)
	})
}

// plausible tells a date from a slip ("exp 1926-01-01"), which the food is better off without.
func plausible(date string) bool { return date >= "2000" && date < "2100" }

func (w writer) addToKitchen(ctx context.Context, tx pgx.Tx, items []NewStock) (KitchenAdditionResult, error) {
	out := KitchenAdditionResult{Items: []AddedItem{}}
	products, err := loadProducts(ctx, tx, w.household)
	if err != nil {
		return out, err
	}
	for _, item := range items {
		name, err := cleanName(item.Name)
		if err != nil {
			return out, err
		}
		amount, err := item.amount()
		if err != nil {
			return out, err
		}
		p, err := w.stockProduct(ctx, tx, &products, name)
		if err != nil {
			return out, err
		}
		place, err := placeFor(ctx, tx, w.household, item.Place, p.ID)
		if err != nil {
			return out, err
		}
		id := newID()
		add := payload{
			"id": id, "eventId": newID(), "productId": p.ID, "locationId": place, "source": "manual", "on": today(),
		}
		for k, v := range amount {
			add[k] = v
		}
		if item.ExpiresOn != "" {
			add["expiresOn"] = item.ExpiresOn
		}
		if item.expiryKind != "" {
			add["expiryKind"] = item.expiryKind
		}
		if err := w.Commands.Run(ctx, tx, "inventory.stock.add", add); err != nil {
			return out, err
		}
		out.Items = append(out.Items, AddedItem{id, p.Name})
	}
	return out, nil
}

// stockProduct is the product name means. Unlike on the List, "rice" is the
// unbranded Basmati the household already has, as in the app.
func (w writer) stockProduct(ctx context.Context, tx pgx.Tx, products *[]product, name string) (product, error) {
	if p := productNamed(*products, name); p != nil {
		return *p, nil
	}
	p, err := w.newProduct(ctx, tx, name)
	if err != nil {
		return p, err
	}
	if p.Ingredient != nil {
		for _, other := range *products {
			if (other.Brand == nil || *other.Brand == "") && other.Ingredient != nil && *other.Ingredient == *p.Ingredient {
				return other, nil
			}
		}
	}
	return p, w.create(ctx, tx, products, &p)
}

// amount is the amount fields of a command. Nothing said is "some", never
// the usual pack: nobody counted it.
func (n NewStock) amount() (payload, error) {
	unit, err := unitCode(n.Unit)
	switch {
	case err != nil:
		return nil, err
	case n.Amount != "":
		if err := checkAmount(n.Amount); err != nil {
			return nil, err
		}
		if unit == "" {
			unit = "ea"
		}
		return payload{"amountKind": "exact", "quantity": n.Amount, "unit": unit}, nil
	case unit != "":
		return nil, commands.Invalid("a unit needs an amount")
	case n.level != "":
		return payload{"amountKind": "level", "level": n.level}, nil
	}
	return payload{"amountKind": "level", "level": "full"}, nil
}

// placeFor is the household's first location of a kind, or with no kind,
// where the product usually goes.
func placeFor(ctx context.Context, tx pgx.Tx, hh uuid.UUID, kind string, product uuid.UUID) (uuid.UUID, error) {
	var id *uuid.UUID
	if kind == "" {
		var err error
		if id, _, err = inventory.HomeLocation(ctx, tx, hh, product); err != nil {
			return uuid.Nil, err
		}
		if id == nil {
			return uuid.Nil, refused(codeNoPlace, "this household has no places in its Kitchen yet")
		}
		return *id, nil
	}
	ok, err := one(tx.QueryRow(ctx, `SELECT id FROM location WHERE household_id = $1 AND deleted_at IS NULL AND kind = $2
		ORDER BY sort, created_at, id LIMIT 1`, hh, kind), &id)
	if err != nil {
		return uuid.Nil, err
	}
	if !ok {
		return uuid.Nil, refused(codeNoPlace, "this household has no %s place in its Kitchen", kind)
	}
	return *id, nil
}

// StockEdit is exactly one change; Unit goes with Amount.
type StockEdit struct {
	Amount   *string `json:"amount,omitempty"`
	Unit     *string `json:"unit,omitempty"`
	Portions *int    `json:"portions,omitempty"`
	Level    *string `json:"level,omitempty"`
	Low      *bool   `json:"low,omitempty"`
	UsedUp   *bool   `json:"used_up,omitempty"`
}

func (e StockEdit) check() error {
	n := 0
	for _, set := range []bool{e.Amount != nil, e.Portions != nil, e.Level != nil, e.Low != nil, e.UsedUp != nil} {
		if set {
			n++
		}
	}
	switch {
	case n != 1:
		return commands.Invalid("send exactly one of amount, portions, level, low and used_up")
	case e.Unit != nil && e.Amount == nil:
		return commands.Invalid("a unit needs an amount")
	case e.UsedUp != nil && !*e.UsedUp:
		return commands.Invalid("used_up can only be true")
	}
	return nil
}

// UpdateStock changes how much is left of an item.
func (s *Service) UpdateStock(ctx context.Context, key string, id uuid.UUID, in StockEdit) error {
	if err := in.check(); err != nil {
		return err
	}
	_, err := do(ctx, s, key, "api.kitchen.update", target[StockEdit]{id, in}, nil, func(ctx context.Context, tx pgx.Tx, w writer) (nothing, error) {
		var (
			kind string
			unit *string
			low  bool
		)
		ok, err := one(tx.QueryRow(ctx, `SELECT amount_kind, unit, low FROM stock_item WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, id, w.household), &kind, &unit, &low)
		if err != nil {
			return nothing{}, err
		}
		if !ok {
			return nothing{}, commands.Gone("this item isn't in the Kitchen")
		}
		typ, change, err := in.command(kind, unit, low)
		if err != nil || typ == "" {
			return nothing{}, err
		}
		change["id"], change["eventId"] = id, newID()
		return nothing{}, s.Commands.Run(ctx, tx, typ, change)
	})
	return err
}

// command is the inventory command that makes the change to an item that
// counts by kind and unit. "" when it is that way already.
func (e StockEdit) command(kind string, unit *string, low bool) (string, payload, error) {
	switch {
	case e.UsedUp != nil, e.Portions != nil && *e.Portions == 0:
		return "inventory.stock.use_up", payload{}, nil
	case e.Low != nil && *e.Low == low:
		return "", nil, nil
	case e.Low != nil && *e.Low:
		return "inventory.stock.mark_low", payload{}, nil
	case e.Low != nil:
		return "inventory.stock.unmark_low", payload{}, nil
	case e.Level != nil && kind == "level":
		return "inventory.stock.set_level", payload{"level": e.Level}, nil
	case e.Level != nil:
		return "inventory.stock.update", payload{"amount": payload{"amountKind": "level", "level": e.Level}}, nil
	case e.Portions != nil && kind == "portions":
		return "inventory.stock.adjust", payload{"portions": e.Portions}, nil
	case e.Portions != nil:
		return "inventory.stock.update", payload{"amount": payload{"amountKind": "portions", "portions": e.Portions}}, nil
	}
	to := ""
	if e.Unit != nil {
		var err error
		if to, err = unitCode(*e.Unit); err != nil {
			return "", nil, err
		}
	}
	if zero(*e.Amount) {
		return "inventory.stock.use_up", payload{}, nil
	}
	if kind == "exact" && unit != nil && (to == "" || to == *unit) {
		return "inventory.stock.adjust", payload{"quantity": e.Amount}, nil
	}
	if to == "" {
		to = "ea"
	}
	return "inventory.stock.update", payload{"amount": payload{"amountKind": "exact", "quantity": e.Amount, "unit": to}}, nil
}
