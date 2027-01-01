package capture

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/barcode"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/inventory"
	"github.com/a-jay98/stockpot/internal/shopping"
)

// Commit is capture.commit: add the given lines to inventory in one go.
// TickList ticks off matching shopping list items.
type Commit struct {
	ID       uuid.UUID   `json:"id"`
	Lines    []uuid.UUID `json:"lines"`
	TickList bool        `json:"tickList"`
}

type line struct {
	ID         uuid.UUID
	Raw        string
	Name       *string
	Qty        *string
	Unit       *string
	Count      int
	Kind       string
	Product    *uuid.UUID
	Ingredient *uuid.UUID
	Location   *uuid.UUID
	ExpiresOn  *time.Time
	ExpiryKind *string
	AmountKind string
	Level      *string
	Split      *splitJSON
	State      string
	Barcode    *string
	Items      []uuid.UUID
	ShopItem   *uuid.UUID
	Source     string
}

const lineCols = `id, raw, name, qty::text, unit, count, kind, product_id, ingredient_id, location_id, expires_on, expiry_kind,
	amount_kind, level, split, state, barcode, stock_item_ids, shopping_item_id, match_source`

func scanLines(rows pgx.Rows) ([]line, error) {
	defer rows.Close()
	var out []line
	for rows.Next() {
		var l line
		var split []byte
		if err := rows.Scan(&l.ID, &l.Raw, &l.Name, &l.Qty, &l.Unit, &l.Count, &l.Kind, &l.Product, &l.Ingredient, &l.Location,
			&l.ExpiresOn, &l.ExpiryKind, &l.AmountKind, &l.Level, &split, &l.State, &l.Barcode, &l.Items, &l.ShopItem, &l.Source); err != nil {
			return nil, err
		}
		if len(split) > 0 && string(split) != "null" {
			l.Split = &splitJSON{}
			if err := json.Unmarshal(split, l.Split); err != nil {
				return nil, fmt.Errorf("capture line %s split: %w", l.ID, err)
			}
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

type header struct {
	Kind        string
	Trip        *uuid.UUID
	Status      string
	Store       *uuid.UUID
	PurchasedAt *time.Time
	CommittedAt *time.Time
	UndoneAt    *time.Time
}

// boughtAt is when the food came in (never later than the command) and that
// day in the household.
func (h header) boughtAt(ctx context.Context) (at, on time.Time) {
	at = commands.ClientTime(ctx)
	if h.PurchasedAt != nil && h.PurchasedAt.Before(at) {
		at = *h.PurchasedAt
	}
	return at, localDay(at)
}

func loadHeader(ctx context.Context, tx pgx.Tx, hh, id uuid.UUID) (header, error) {
	var h header
	err := tx.QueryRow(ctx, `SELECT c.kind, c.trip_id, c.status, s.id, c.purchased_at, c.committed_at, c.undone_at
		FROM capture c LEFT JOIN store s ON s.id = c.store_id AND s.deleted_at IS NULL
		WHERE c.id = $1 AND c.household_id = $2 AND c.deleted_at IS NULL FOR UPDATE OF c`, id, hh).
		Scan(&h.Kind, &h.Trip, &h.Status, &h.Store, &h.PurchasedAt, &h.CommittedAt, &h.UndoneAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return h, commands.Gone("capture no longer exists")
	}
	return h, err
}

// localDay is t's household-local date as a UTC-midnight value.
func localDay(t time.Time) time.Time {
	y, m, d := t.In(shopping.HouseholdZone).Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

func (s *Service) commit(ctx context.Context, tx pgx.Tx, p Commit) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if len(p.Lines) > maxLines {
		return commands.Invalid("a capture has at most %d lines", maxLines)
	}
	h, err := loadHeader(ctx, tx, hh, p.ID)
	if err != nil {
		return err
	}
	switch h.Status {
	case StatusCommitted:
		return nil // added on another device
	case StatusCancelled:
		return commands.Gone("capture was cancelled")
	}
	if h.Kind == KindReceipt {
		// Only capture.receipt.save says what each line may change. An app
		// from before it would add everything, ticked items included.
		return commands.Invalid("update the app, then open this receipt again to save it")
	}
	at, on := h.boughtAt(ctx)

	rows, err := tx.Query(ctx, `SELECT `+lineCols+` FROM capture_line
		WHERE capture_id = $1 AND id = ANY ($2) AND deleted_at IS NULL ORDER BY n`, p.ID, p.Lines)
	if err != nil {
		return err
	}
	lines, err := scanLines(rows)
	if err != nil {
		return err
	}
	var user *uuid.UUID
	if pr := identity.PrincipalFrom(ctx); pr != nil {
		user = &pr.UserID
	}
	var (
		added  int
		gone   []uuid.UUID
		ticked = []uuid.UUID{} // never NULL in SQL: id = ANY (NULL) matches nothing
	)
	for _, l := range lines {
		if !included(l) {
			continue
		}
		product, ok, err := s.product(ctx, tx, hh, l)
		if err != nil {
			return err
		}
		if !ok {
			gone = append(gone, l.ID) // deleted meanwhile: skipped and reported, like cook
			continue
		}
		var shop *uuid.UUID
		items, err := addLine(ctx, tx, hh, p.ID, l, product, on, at, h.Store)
		if err != nil {
			return err
		}
		if p.TickList && len(items) > 0 {
			if shop, err = tick(ctx, tx, hh, product, items[0], at, user, ticked); err != nil {
				return err
			}
			if shop != nil {
				ticked = append(ticked, *shop)
			}
		}
		if l.Barcode != nil {
			// Lines stored before keys were checked may carry a bad code: skip
			// learning it rather than block the commit.
			if _, kerr := barcode.NormalizeKey(*l.Barcode); kerr != nil {
				slog.WarnContext(ctx, "capture line barcode not learned", "line", l.ID, "err", kerr)
			} else if err := barcode.Learn(ctx, tx, hh, BarcodeID(l.ID), product, *l.Barcode); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE capture_line SET state = 'added', product_id = $2, stock_item_ids = $3, shopping_item_id = $4 WHERE id = $1`,
			l.ID, product, items, shop); err != nil {
			return err
		}
		added++
	}
	if added == 0 && len(gone) == 0 {
		return commands.Invalid("nothing to add: pick at least one line with a product")
	}
	return finishCommit(ctx, tx, p.ID, user, gone)
}

// finishCommit marks a capture committed and reports the lines skipped
// because their product was deleted meanwhile.
func finishCommit(ctx context.Context, tx pgx.Tx, id uuid.UUID, user *uuid.UUID, gone []uuid.UUID) error {
	if gone == nil {
		gone = []uuid.UUID{}
	}
	goneJSON, _ := json.Marshal(gone)
	if _, err := tx.Exec(ctx, `UPDATE capture SET status = 'committed', committed_at = $4, committed_by = $2,
		summary = summary || jsonb_build_object('gone', $3::jsonb) WHERE id = $1`, id, user, goneJSON, commands.ClientTime(ctx)); err != nil {
		return err
	}
	return refreshSummary(ctx, tx, id)
}

// included: the user kept the line, it is food, and it has a product or a
// name to create one from.
func included(l line) bool {
	if l.State != StateProposed && l.State != StateNeedsYou {
		return false
	}
	if l.Kind == "not_food" {
		return false
	}
	return l.Product != nil || (l.Name != nil && strings.TrimSpace(*l.Name) != "")
}

// product is the line's product: the picked one if still live (ok false if
// deleted), else the named one, created under the line's derived id when new.
func (s *Service) product(ctx context.Context, tx pgx.Tx, hh uuid.UUID, l line) (uuid.UUID, bool, error) {
	if l.Product != nil {
		ok, err := exists(ctx, tx, `SELECT 1 FROM product WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, *l.Product, hh)
		return *l.Product, ok, err
	}
	want := ProductID(l.ID)
	id, err := catalog.EnsureProduct(ctx, tx, s.d.Resolver, hh, *l.Name, want)
	if err != nil {
		return id, false, err
	}
	if id == want && l.Ingredient != nil {
		// A product made here takes the line's ingredient (picked or matched).
		if _, err := tx.Exec(ctx, `UPDATE product p SET ingredient_id = i.id, match_source = 'user', match_confidence = 1,
			enrich_state = 'done', category_id = coalesce(i.category_id, p.category_id)
			FROM ingredient i WHERE p.id = $1 AND i.id = $2 AND (i.household_id IS NULL OR i.household_id = $3)`, id, *l.Ingredient, hh); err != nil {
			return id, false, err
		}
	}
	return id, true, catalog.FillBuyUnits(ctx, tx, id)
}

type productDefaults struct {
	Qty, Unit *string
}

// amountOf is what a line adds: its own amount (count × qty), else the
// product's usual amount, else count × 1 ea. A rough level starts as the
// line says, else full.
// Mirrored by lineAmount in web/src/features/capture/plan.ts.
func amountOf(ctx context.Context, tx pgx.Tx, l line, d productDefaults) (inventory.Amount, error) {
	a := inventory.Amount{Kind: l.AmountKind}
	count := max(l.Count, 1)
	switch l.AmountKind {
	case "level":
		a.Level = ptr("full")
		if l.Level != nil {
			a.Level = l.Level
		}
	case "portions":
		n := count
		if l.Qty != nil && l.Unit == nil {
			var q int
			if _, err := fmt.Sscan(*l.Qty, &q); err == nil && q > 0 {
				n = q * count
			}
		}
		a.Portions = &n
	default:
		qty, unit := l.Qty, l.Unit
		if qty == nil && unit == nil {
			qty, unit = d.Qty, d.Unit
		}
		if unit == nil {
			unit = ptr("ea")
		}
		if qty == nil {
			qty = ptr("1")
		}
		if count > 1 {
			var total string
			if err := tx.QueryRow(ctx, `SELECT trim_scale($1::text::numeric * $2)::text`, *qty, count).Scan(&total); err != nil {
				return a, err
			}
			qty = &total
		}
		a.Quantity, a.Unit = qty, unit
	}
	return a, nil
}

// lineLocation is where a line goes: its own live location, else where the
// product usually goes
// (inventory.HomeLocation; the web commitPlan picks the same).
func lineLocation(ctx context.Context, tx pgx.Tx, hh uuid.UUID, want *uuid.UUID, product uuid.UUID) (uuid.UUID, error) {
	if want != nil {
		var live bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM location WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL)`,
			*want, hh).Scan(&live); err != nil {
			return uuid.Nil, err
		}
		if live {
			return *want, nil
		}
	}
	id, _, err := inventory.HomeLocation(ctx, tx, hh, product)
	if err != nil {
		return uuid.Nil, err
	}
	if id == nil {
		return uuid.Nil, commands.Invalid("add a storage location first")
	}
	return *id, nil
}

// location is a live location: want, else the household's first.
func location(ctx context.Context, tx pgx.Tx, hh uuid.UUID, want *uuid.UUID) (uuid.UUID, error) {
	var id uuid.UUID
	err := tx.QueryRow(ctx, `SELECT l.id FROM location l WHERE l.household_id = $1 AND l.deleted_at IS NULL
		ORDER BY coalesce(l.id = $2, false) DESC, l.sort, l.created_at LIMIT 1`, hh, want).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return id, commands.Invalid("add a storage location first")
	}
	return id, err
}

// addLine creates the line's stock (split into portions when asked) and
// records the purchase. It returns the live items it made.
func addLine(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID, l line, product uuid.UUID, on, at time.Time, store *uuid.UUID) ([]uuid.UUID, error) {
	var d productDefaults
	if err := tx.QueryRow(ctx, `SELECT p.default_qty::text, p.default_unit FROM product p WHERE p.id = $1`, product).Scan(&d.Qty, &d.Unit); err != nil {
		return nil, err
	}
	amount, err := amountOf(ctx, tx, l, d)
	if err != nil {
		return nil, err
	}
	items, err := addStock(ctx, tx, hh, capture, l, product, amount, on)
	if err != nil {
		return nil, err
	}
	var qty, unit *string
	if amount.Kind == "exact" {
		qty, unit = amount.Quantity, amount.Unit
	}
	return items, shopping.RecordCapturePurchase(ctx, tx, hh, product, store, l.ID, at, qty, unit)
}

// addStock creates the line's stock item with the given amount, split into
// portions when asked, and returns the live items it made.
func addStock(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID, l line, product uuid.UUID, amount inventory.Amount, on time.Time) ([]uuid.UUID, error) {
	loc, err := lineLocation(ctx, tx, hh, l.Location, product)
	if err != nil {
		return nil, err
	}
	item := ItemID(l.ID)
	if _, err := inventory.AddStock(ctx, tx, hh, inventory.StockIn{
		Item: item, Event: EventID(item, "add"), Product: product, Location: loc, Amount: amount,
		ExpiresOn: l.ExpiresOn, ExpiryKind: l.ExpiryKind, Source: "capture", On: on,
		CaptureLine: &l.ID, Capture: &capture,
	}); err != nil {
		return nil, err
	}
	items := []uuid.UUID{item}
	if sp := l.Split; sp != nil && sp.Parts > 1 && fits(amount, sp) {
		to := loc
		if sp.LocationID != nil {
			if to, err = location(ctx, tx, hh, sp.LocationID); err != nil {
				return nil, err
			}
		}
		parts := make([]inventory.SplitPart, sp.Parts)
		for i := range parts {
			id := PartID(l.ID, i+1)
			parts[i] = inventory.SplitPart{ID: id, EventID: EventID(id, "split")}
			if len(sp.Amounts) == sp.Parts {
				a := sp.Amounts[i]
				if amount.Kind == "exact" {
					parts[i].Quantity = &a
				} else {
					n, _ := strconv.Atoi(a) // fits checked it
					parts[i].Portions = &n
				}
			}
		}
		if err := inventory.SplitStock(ctx, tx, hh, inventory.Split{
			Item: item, Event: EventID(item, "split"), Parts: parts, All: len(sp.Amounts) != sp.Parts,
			Location: &to, On: on, CaptureLine: &l.ID, Capture: &capture,
		}); err != nil {
			return nil, err
		}
		items = items[:0]
		var left bool
		if err := tx.QueryRow(ctx, `SELECT deleted_at IS NULL FROM stock_item WHERE id = $1`, item).Scan(&left); err != nil {
			return nil, err
		}
		if left { // explicit amounts that leave some in the pack
			items = append(items, item)
		}
		for _, part := range parts {
			items = append(items, part.ID)
		}
	}
	return items, nil
}

// tick checks off the oldest open list item of the product (else of its
// ingredient) and links it to the new stock, so it leaves the list.
func tick(ctx context.Context, tx pgx.Tx, hh, product, stock uuid.UUID, at time.Time, user *uuid.UUID, taken []uuid.UUID) (*uuid.UUID, error) {
	var id uuid.UUID
	err := tx.QueryRow(ctx, `SELECT s.id FROM shopping_item s
		JOIN shopping_list l ON l.id = s.list_id AND l.deleted_at IS NULL
		LEFT JOIN product sp ON sp.id = s.product_id
		WHERE s.household_id = $1 AND s.deleted_at IS NULL AND s.checked_at IS NULL AND s.stock_item_id IS NULL
		  AND NOT (s.id = ANY ($3))
		  AND (s.product_id = $2 OR (sp.ingredient_id IS NOT NULL AND sp.ingredient_id = (SELECT ingredient_id FROM product WHERE id = $2)))
		ORDER BY s.product_id = $2 DESC, s.created_at, s.id LIMIT 1 FOR UPDATE OF s`, hh, product, taken).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `UPDATE shopping_item SET checked_at = $2, checked_by = $3, stock_item_id = $4 WHERE id = $1`, id, at, user, stock)
	return &id, err
}

func (s *Service) undo(ctx context.Context, tx pgx.Tx, p Ref) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	h, err := loadHeader(ctx, tx, hh, p.ID)
	if err != nil {
		return err
	}
	receipt := h.Kind == KindReceipt
	if h.UndoneAt != nil || (receipt && h.Status == StatusReview) {
		return nil // already undone (another device)
	}
	if h.Status != StatusCommitted || h.CommittedAt == nil {
		return commands.Invalid("nothing was added from this capture yet")
	}
	if !receipt && commands.ClientTime(ctx).Sub(*h.CommittedAt) > UndoWindow {
		return commands.Invalid("a capture can only be undone within 24 hours")
	}
	rows, err := tx.Query(ctx, `SELECT `+lineCols+` FROM capture_line WHERE capture_id = $1 AND state = 'added' AND deleted_at IS NULL ORDER BY n`, p.ID)
	if err != nil {
		return err
	}
	lines, err := scanLines(rows)
	if err != nil {
		return err
	}
	kept := []uuid.UUID{}
	stays := map[uuid.UUID][]uuid.UUID{} // line → its stock that was kept
	var ids []uuid.UUID                  // lines whose stock all went: their purchases are forgotten
	for _, l := range lines {
		// A receipt only set the amount of something put away before it: give
		// the old amount back, unless it was used or changed since.
		if fixed, err := amountOnly(ctx, tx, l); err != nil {
			return err
		} else if fixed {
			ok, err := inventory.RestoreAmount(ctx, tx, hh, p.ID, l.Items[0], EventID(l.ID, "receipt.undo"))
			if err != nil {
				return err
			}
			if !ok {
				kept = append(kept, l.Items[0])
				stays[l.ID] = l.Items
			} else if err := shopping.RestorePurchase(ctx, tx, hh, *l.ShopItem); err != nil {
				return err
			}
			continue
		}
		var removed []uuid.UUID
		for _, it := range l.Items {
			ok, err := inventory.UndoCaptureItem(ctx, tx, hh, p.ID, it, EventID(it, "undo"))
			if err != nil {
				return err
			}
			if ok {
				removed = append(removed, it)
			} else {
				kept = append(kept, it)
				stays[l.ID] = append(stays[l.ID], it)
			}
		}
		if len(removed) == len(l.Items) {
			ids = append(ids, l.ID)
		}
		if l.ShopItem != nil && len(removed) > 0 {
			// The item it ticked goes back on the list.
			q := `UPDATE shopping_item SET checked_at = NULL, checked_by = NULL, stock_item_id = NULL, deleted_at = NULL
				WHERE id = $1 AND household_id = $2 AND stock_item_id = ANY ($3)`
			if _, err := tx.Exec(ctx, q, *l.ShopItem, hh, removed); err != nil {
				return err
			}
		}
	}
	if err := shopping.ForgetCapturePurchases(ctx, tx, hh, ids); err != nil {
		return err
	}
	slices.SortFunc(kept, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	keptJSON, _ := json.Marshal(kept)
	if receipt {
		return reopen(ctx, tx, hh, p.ID, stays, keptJSON)
	}
	_, err = tx.Exec(ctx, `UPDATE capture SET undone_at = now(), summary = summary || jsonb_build_object('kept', $2::jsonb) WHERE id = $1`, p.ID, keptJSON)
	return err
}

// amountOnly reports whether an added line stands for stock it didn't
// create: a receipt line whose amount was applied to a ticked item.
func amountOnly(ctx context.Context, tx pgx.Tx, l line) (bool, error) {
	if l.ShopItem == nil || len(l.Items) != 1 {
		return false, nil
	}
	return exists(ctx, tx, `SELECT 1 FROM stock_item WHERE id = $1 AND capture_line_id IS DISTINCT FROM $2`, l.Items[0], l.ID)
}

func ptr[T any](v T) *T { return &v }

// fits reports whether a line's split can cut its amount (as the web
// commitPlan does). A split that doesn't fit is left out, so the line is
// added whole rather than failing the whole commit.
func fits(a inventory.Amount, sp *splitJSON) bool {
	if a.Kind == "level" {
		return false
	}
	var want []inventory.Amount
	if len(sp.Amounts) == sp.Parts {
		for _, s := range sp.Amounts {
			w := inventory.Amount{}
			if a.Kind == "exact" {
				w.Quantity = &s
			} else {
				n, err := strconv.Atoi(s)
				if err != nil {
					return false
				}
				w.Portions = &n
			}
			want = append(want, w)
		}
	}
	_, err := inventory.PlanSplit(a, sp.Parts, want)
	return err == nil
}
