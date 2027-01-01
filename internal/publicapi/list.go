package publicapi

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/capture/text"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/units"
)

// maxTicked is how many ticked items a read of the List adds. Items ticked
// through the API stay on it, hidden in the app, so they would pile up.
const maxTicked = 100

// ShoppingItem is an item on the List. Nil: not set.
type ShoppingItem struct {
	ID       uuid.UUID
	Name     string
	Amount   *string
	Unit     *string
	Category *string
	Stores   []string
	Note     *string
	AddedBy  *string
	AddedVia *string
	AddedAt  time.Time
	Ticked   bool
}

// firstList is the SQL for the household's ($1) List.
const firstList = `(SELECT id FROM shopping_list WHERE household_id = $1 AND deleted_at IS NULL ORDER BY sort, id LIMIT 1)`

// List reads the List, with the last ticked items at the end if asked.
func (s *Service) List(ctx context.Context, ticked bool) ([]ShoppingItem, error) {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, `
		SELECT i.id, coalesce(p.name, i.text), trim_scale(i.qty)::text, i.unit, c.name,
			ARRAY(SELECT st.name FROM unnest(i.store_ids) WITH ORDINALITY u (id, n)
				JOIN store st ON st.id = u.id AND st.deleted_at IS NULL ORDER BY u.n),
			nullif(i.note, ''), u.display_name, i.added_via, i.created_at, i.checked_at IS NOT NULL
		FROM shopping_item i
		LEFT JOIN product p ON p.id = i.product_id AND p.deleted_at IS NULL
		LEFT JOIN category c ON c.id = coalesce(i.category_id, p.category_id) AND c.deleted_at IS NULL
		LEFT JOIN app_user u ON u.id = i.added_by
		WHERE i.list_id = `+firstList+` AND i.deleted_at IS NULL AND (i.checked_at IS NULL OR $2 AND i.id IN (
			SELECT id FROM shopping_item WHERE list_id = i.list_id AND deleted_at IS NULL AND checked_at IS NOT NULL
			ORDER BY checked_at DESC, id LIMIT $3))
		ORDER BY i.checked_at DESC NULLS FIRST, i.sort, i.created_at, i.id`, hh, ticked, maxTicked)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[ShoppingItem])
}

// NewItem is something to add to the List. Empty: not given.
type NewItem struct {
	Name   string `json:"name"`
	Amount string `json:"amount,omitempty"`
	Unit   string `json:"unit,omitempty"`
	Store  string `json:"store,omitempty"`
	Note   string `json:"note,omitempty"`
}

// ListAddition is what to add: Text or Items.
type ListAddition struct {
	Text  *string   `json:"text,omitempty"`
	Items []NewItem `json:"items,omitempty"`
}

// AddedItem is something that was added.
type AddedItem struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

// ListAdditionResult says what happened to each item.
type ListAdditionResult struct {
	Items []AddedItem `json:"items"`
	// Already are the items the List had, in the caller's words.
	Already []string `json:"already"`
}

// Say is the result as something to speak.
func (r ListAdditionResult) Say() string { return sayAdded(names(r.Items), r.Already) }

func names(items []AddedItem) []string {
	return itemNames(items, func(a AddedItem) string { return a.Name })
}

func itemNames[T any](items []T, name func(T) string) []string {
	out := make([]string, len(items))
	for i, item := range items {
		out[i] = name(item)
	}
	return out
}

// AddToList puts items on the List, all or none, as the app's add does.
func (s *Service) AddToList(ctx context.Context, key string, in ListAddition) (ListAdditionResult, error) {
	// Dates, places and rough amounts say nothing about what to buy.
	items, err := itemsOf(ctx, s, in.Text, in.Items, func(i text.Item) NewItem {
		amount, unit := readAmount(i)
		return NewItem{Name: i.Name, Amount: amount, Unit: unit}
	})
	if err != nil {
		return ListAdditionResult{}, err
	}
	return do(ctx, s, key, "api.list.add", in, itemNames(items, func(i NewItem) string { return i.Name }), func(ctx context.Context, tx pgx.Tx, w writer) (ListAdditionResult, error) {
		return w.addToList(ctx, tx, items)
	})
}

func (w writer) addToList(ctx context.Context, tx pgx.Tx, items []NewItem) (ListAdditionResult, error) {
	out := ListAdditionResult{Items: []AddedItem{}, Already: []string{}}
	var list *uuid.UUID
	if err := tx.QueryRow(ctx, `SELECT `+firstList, w.household).Scan(&list); err != nil {
		return out, err
	}
	if list == nil {
		return out, refused(codeNoList, "this household has no List")
	}
	products, err := loadProducts(ctx, tx, w.household)
	if err != nil {
		return out, err
	}
	open, err := loadOpen(ctx, tx, *list, products)
	if err != nil {
		return out, err
	}
	for _, item := range items {
		name, err := cleanName(item.Name)
		if err != nil {
			return out, err
		}
		p := productNamed(products, name)
		known := p != nil
		if !known {
			made, err := w.newProduct(ctx, tx, name)
			if err != nil {
				return out, err
			}
			p = &made
		}
		add, err := newItem(ctx, tx, w.household, item, p, known)
		if err != nil {
			return out, err
		}
		if open.has(p) {
			out.Already = append(out.Already, name)
			continue
		}
		if !known {
			if err := w.create(ctx, tx, &products, p); err != nil {
				return out, err
			}
		}
		id := newID()
		add["id"], add["listId"], add["productId"] = id, list, p.ID
		if err := w.Commands.Run(ctx, tx, "shopping.item.add", add); err != nil {
			return out, err
		}
		out.Items = append(out.Items, AddedItem{id, p.Name})
		open.add(p, p.Name)
	}
	return out, nil
}

// newItem is the shopping.item.add payload for item, which is p: what wasn't
// given is as usual. The command itself fills a unit still missing with the
// one the product's ingredient is bought in.
func newItem(ctx context.Context, tx pgx.Tx, hh uuid.UUID, item NewItem, p *product, known bool) (payload, error) {
	unit, err := unitCode(item.Unit)
	if err != nil {
		return nil, err
	}
	if item.Amount != "" {
		if err := checkAmount(item.Amount); err != nil {
			return nil, err
		}
	}
	add := payload{"text": p.Name}
	var h habit
	if known {
		if h, err = usual(ctx, tx, p); err != nil {
			return nil, err
		}
		if p.Category != nil {
			add["categoryId"] = p.Category
		}
	}
	switch {
	case item.Amount != "":
		add["qty"] = item.Amount
	case h.Amount != nil && (unit == "" || h.Unit != nil && unit == *h.Unit):
		add["qty"] = h.Amount
	}
	switch {
	case unit != "":
		// A unit picked by hand is the product's from now on, as in the app.
		add["unit"], add["rememberAmount"] = unit, true
	case h.Unit != nil:
		add["unit"] = h.Unit
	}
	switch {
	case strings.TrimSpace(item.Store) != "":
		stores, err := storesNamed(ctx, tx, hh, []string{item.Store})
		if err != nil {
			return nil, err
		}
		add["storeIds"] = stores
	case h.Store != nil:
		add["storeIds"] = []uuid.UUID{*h.Store}
	}
	if note := strings.TrimSpace(item.Note); note != "" {
		add["note"] = note
	}
	return add, nil
}

func checkAmount(amount string) error {
	if q, err := units.ParseQuantity(amount); err != nil || zero(q) {
		return commands.Invalid("an amount is a number above zero")
	}
	return nil
}

// newID is a time-ordered id, like the ones the app makes.
func newID() uuid.UUID { return uuid.Must(uuid.NewV7()) }

// openItems is what the List has unticked: adding one of these again is no news.
type openItems struct {
	products, ingredients map[uuid.UUID]bool
	texts                 map[string]bool
}

func loadOpen(ctx context.Context, tx pgx.Tx, list uuid.UUID, products []product) (openItems, error) {
	o := openItems{map[uuid.UUID]bool{}, map[uuid.UUID]bool{}, map[string]bool{}}
	byID := make(map[uuid.UUID]*product, len(products))
	for i := range products {
		byID[products[i].ID] = &products[i]
	}
	rows, err := tx.Query(ctx, `SELECT product_id, text FROM shopping_item WHERE list_id = $1 AND deleted_at IS NULL AND checked_at IS NULL`, list)
	if err != nil {
		return o, err
	}
	var (
		id   *uuid.UUID
		name string
	)
	_, err = pgx.ForEachRow(rows, []any{&id, &name}, func() error {
		var p *product
		if id != nil {
			p = byID[*id]
		}
		o.add(p, name)
		return nil
	})
	return o, err
}

func (o openItems) add(p *product, name string) {
	if name != "" {
		o.texts[strings.ToLower(name)] = true
	}
	if p == nil {
		return
	}
	o.products[p.ID] = true
	if p.Ingredient != nil {
		o.ingredients[*p.Ingredient] = true
	}
}

func (o openItems) has(p *product) bool {
	return o.products[p.ID] || o.texts[strings.ToLower(p.Name)] || p.Ingredient != nil && o.ingredients[*p.Ingredient]
}

// storesNamed finds the household's stores by name, ignoring case. Stores are never created here.
func storesNamed(ctx context.Context, tx pgx.Tx, hh uuid.UUID, names []string) ([]uuid.UUID, error) {
	out := []uuid.UUID{}
	for _, n := range names {
		var id uuid.UUID
		ok, err := one(tx.QueryRow(ctx, `SELECT id FROM store WHERE household_id = $1 AND deleted_at IS NULL AND lower(name) = lower($2)
			ORDER BY sort, id LIMIT 1`, hh, strings.TrimSpace(n)), &id)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, refused(codeUnknownStore, "no store is called %q", n)
		}
		out = append(out, id)
	}
	return out, nil
}

// ListEdit changes an item. Nil: leave it; "" or an empty list: clear it.
type ListEdit struct {
	Name   *string   `json:"name,omitempty"`
	Amount *string   `json:"amount,omitempty"`
	Unit   *string   `json:"unit,omitempty"`
	Stores *[]string `json:"stores,omitempty"`
	Note   *string   `json:"note,omitempty"`
	Ticked *bool     `json:"ticked,omitempty"`
}

// target is a request about one item, for the audit log and replays.
type target[T any] struct {
	ID   uuid.UUID `json:"id"`
	Edit T         `json:"edit"`
}

// UpdateListItem edits and ticks an item, everything or nothing.
func (s *Service) UpdateListItem(ctx context.Context, key string, id uuid.UUID, in ListEdit) error {
	var names []string
	if in.Name != nil {
		names = []string{*in.Name}
	}
	_, err := do(ctx, s, key, "api.list.update", target[ListEdit]{id, in}, names, func(ctx context.Context, tx pgx.Tx, w writer) (nothing, error) {
		return nothing{}, w.updateListItem(ctx, tx, id, in)
	})
	return err
}

func (w writer) updateListItem(ctx context.Context, tx pgx.Tx, id uuid.UUID, in ListEdit) error {
	var (
		name    string
		current *uuid.UUID
		stock   *uuid.UUID
		ticked  bool
	)
	ok, err := one(tx.QueryRow(ctx, `SELECT coalesce(p.name, i.text), i.product_id, i.stock_item_id, i.checked_at IS NOT NULL
		FROM shopping_item i LEFT JOIN product p ON p.id = i.product_id AND p.deleted_at IS NULL
		WHERE i.id = $1 AND i.household_id = $2 AND i.deleted_at IS NULL`, id, w.household), &name, &current, &stock, &ticked)
	if err != nil {
		return err
	}
	if !ok {
		return commands.Gone("this item isn't on the List")
	}
	if in.Ticked != nil && ticked && !*in.Ticked {
		if err := w.untick(ctx, tx, id, stock); err != nil {
			return err
		}
	}
	products, err := loadProducts(ctx, tx, w.household)
	if err != nil {
		return err
	}
	edit, err := w.listEdit(ctx, tx, in, name, current, &products)
	if err != nil {
		return err
	}
	if len(edit) > 0 {
		edit["id"] = id
		if err := w.Commands.Run(ctx, tx, "shopping.item.update", edit); err != nil {
			return err
		}
		if p, ok := edit["productId"].(uuid.UUID); ok {
			current = &p
		}
	}
	if in.Ticked == nil || ticked || !*in.Ticked {
		return nil
	}
	// As a tick outside a trip: bought, and put away in its usual place.
	check := payload{"id": id, "inventory": payload{"stockItemId": newID()}}
	if current == nil {
		p, err := w.ensureProduct(ctx, tx, &products, name)
		if err != nil {
			return err
		}
		check["productId"] = p.ID
	}
	return w.Commands.Run(ctx, tx, "shopping.item.check", check)
}

// untick undoes a tick, and takes the item back out of the Kitchen if it was
// put away.
func (s *Service) untick(ctx context.Context, tx pgx.Tx, id uuid.UUID, stock *uuid.UUID) error {
	if stock == nil {
		return s.Commands.Run(ctx, tx, "shopping.item.uncheck", payload{"id": id})
	}
	if err := s.Commands.Run(ctx, tx, "shopping.item.take_back", payload{"id": id, "stockItemId": stock}); err != nil {
		return err
	}
	// Taking back leaves an item that was used or moved since as it is.
	var still bool
	if err := tx.QueryRow(ctx, `SELECT checked_at IS NOT NULL FROM shopping_item WHERE id = $1`, id).Scan(&still); err != nil {
		return err
	}
	if still {
		return refused(codeAlreadyUsed, "this item was put away and used or changed since")
	}
	return nil
}

// listEdit is the shopping.item.update payload for in, empty when nothing but the tick changes.
func (w writer) listEdit(ctx context.Context, tx pgx.Tx, in ListEdit, name string, current *uuid.UUID, products *[]product) (payload, error) {
	edit := payload{}
	if in.Name != nil {
		to, err := cleanName(*in.Name)
		if err != nil {
			return nil, err
		}
		if to != name {
			p, err := w.ensureProduct(ctx, tx, products, to)
			if err != nil {
				return nil, err
			}
			if current == nil || *current != p.ID {
				// It is another product now, with that one's category.
				edit["text"], edit["productId"], edit["categoryId"] = p.Name, p.ID, nil
			}
		}
	}
	if in.Amount != nil {
		if *in.Amount != "" {
			if err := checkAmount(*in.Amount); err != nil {
				return nil, err
			}
		}
		edit["qty"] = orNull(*in.Amount)
	}
	if in.Unit != nil {
		unit, err := unitCode(*in.Unit)
		if err != nil {
			return nil, err
		}
		edit["unit"] = orNull(unit)
	}
	if in.Stores != nil {
		stores, err := storesNamed(ctx, tx, w.household, *in.Stores)
		if err != nil {
			return nil, err
		}
		edit["storeIds"] = stores
	}
	if in.Note != nil {
		edit["note"] = orNull(strings.TrimSpace(*in.Note))
	}
	return edit, nil
}

// RemoveListItem takes an item off the List. One that is off already is fine.
func (s *Service) RemoveListItem(ctx context.Context, key string, id uuid.UUID) error {
	_, err := do(ctx, s, key, "api.list.remove", AddedItem{ID: id}, nil, func(ctx context.Context, tx pgx.Tx, w writer) (nothing, error) {
		var ours bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM shopping_item WHERE id = $1 AND household_id = $2)`, id, w.household).Scan(&ours); err != nil {
			return nothing{}, err
		}
		if !ours {
			return nothing{}, commands.Gone("this item isn't on the List")
		}
		return nothing{}, s.Commands.Run(ctx, tx, "shopping.item.delete", payload{"id": id})
	})
	return err
}
