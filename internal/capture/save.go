package capture

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/inventory"
	"github.com/a-jay98/stockpot/internal/shopping"
)

// What saving a receipt may do with a line. Everything but ActionPrice is a
// choice the user made for that line; nothing else changes the kitchen, the
// list or an amount.
const (
	// ActionPrice keeps the line's price and changes nothing.
	ActionPrice = "price"
	// ActionTick crosses an open list item off and puts it away.
	ActionTick = "tick"
	// ActionAdd puts an item that wasn't on the list in the kitchen.
	ActionAdd = "add"
	// ActionAmount gives an item already put away the receipt's amount.
	ActionAmount = "amount"
)

// ReceiptSave is capture.receipt.save: keep a receipt's prices and do what
// the user picked per line. Lines left out are skipped.
type ReceiptSave struct {
	ID    uuid.UUID  `json:"id"`
	Lines []SaveLine `json:"lines"`
}

// SaveLine is one line's choice. Count, Qty and Unit are how much of it is
// for this kitchen (tick, add) or the amount to set (amount); the line keeps
// what the receipt says, which is what its price is for.
type SaveLine struct {
	ID     uuid.UUID `json:"id"`
	Action string    `json:"action"`
	// ShoppingItemID is the open list item to cross off (tick).
	ShoppingItemID *uuid.UUID `json:"shoppingItemId,omitempty"`
	// StockItemID is the stock whose amount to set (amount).
	StockItemID *uuid.UUID `json:"stockItemId,omitempty"`
	Count       *int       `json:"count,omitempty"`
	Qty         *string    `json:"qty,omitempty"`
	Unit        *string    `json:"unit,omitempty"`
}

func (l *SaveLine) validate() error {
	switch l.Action {
	case ActionPrice, ActionAdd:
	case ActionTick:
		if l.ShoppingItemID == nil {
			return commands.Invalid("tick needs shoppingItemId")
		}
	case ActionAmount:
		if l.StockItemID == nil || l.Qty == nil || l.Unit == nil {
			return commands.Invalid("amount needs stockItemId, qty and unit")
		}
	default:
		return commands.Invalid("action must be price, tick, add or amount")
	}
	if l.Count != nil && (*l.Count < 1 || *l.Count > maxCount) {
		return commands.Invalid("count must be 1-%d", maxCount)
	}
	var err error
	if l.Qty, err = checkQty(l.Qty); err != nil {
		return err
	}
	return checkUnit(l.Unit)
}

// receiptMatch is capture.receipt.match: pair the receipt again with what
// was ticked, for items ticked after it was read. Review sends it on opening.
func (s *Service) receiptMatch(ctx context.Context, tx pgx.Tx, p Ref) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	h, err := loadHeader(ctx, tx, hh, p.ID)
	if err != nil {
		return err
	}
	if h.Kind != KindReceipt || h.Status != StatusReview {
		return nil
	}
	return Reconcile(ctx, tx, hh, p.ID)
}

// receiptRead reads a receipt again that couldn't be read (reading was off,
// no reader was available, or it failed). Any other receipt is left alone.
func (s *Service) receiptRead(ctx context.Context, tx pgx.Tx, p Ref) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if _, err := loadOpen(ctx, tx, hh, p.ID); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `UPDATE capture c SET status = 'queued', error = NULL, attempts = 0
		WHERE id = $1 AND kind = 'receipt' AND status IN ('needs_input', 'failed') AND cardinality(blob_refs) > 0
		  AND NOT EXISTS (SELECT 1 FROM capture_line l WHERE l.capture_id = c.id AND l.deleted_at IS NULL)`, p.ID)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	return s.enqueue(ctx, tx, p.ID)
}

func (s *Service) receiptSave(ctx context.Context, tx pgx.Tx, p ReceiptSave) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if len(p.Lines) < 1 || len(p.Lines) > maxLines {
		return commands.Invalid("save 1-%d lines", maxLines)
	}
	picks := map[uuid.UUID]SaveLine{}
	for _, l := range p.Lines {
		if err := l.validate(); err != nil {
			return err
		}
		if _, ok := picks[l.ID]; ok {
			return commands.Invalid("duplicate line id")
		}
		picks[l.ID] = l
	}
	h, err := loadHeader(ctx, tx, hh, p.ID)
	if err != nil {
		return err
	}
	switch {
	case h.Kind != KindReceipt:
		return commands.Invalid("only receipts are saved")
	case h.Status == StatusCommitted:
		return nil // saved on another device
	case h.Status == StatusCancelled:
		return commands.Gone("capture was cancelled")
	}
	// Pair again now: something may have been ticked since review opened, and
	// a line that is already ticked must not add a second item.
	if err := Reconcile(ctx, tx, hh, p.ID); err != nil {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT `+lineCols+` FROM capture_line
		WHERE capture_id = $1 AND deleted_at IS NULL AND state IN ('proposed', 'needs_you') ORDER BY n`, p.ID)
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
		saved int
		gone  []uuid.UUID
	)
	for _, l := range lines {
		pick, ok := picks[l.ID]
		if !ok {
			if _, err := tx.Exec(ctx, `UPDATE capture_line SET state = 'skipped', shopping_item_id = NULL, stock_item_ids = '{}' WHERE id = $1`, l.ID); err != nil {
				return err
			}
			continue
		}
		missing, err := s.saveLine(ctx, tx, hh, p.ID, h, l, pick, user)
		if err != nil {
			return err
		}
		if missing {
			gone = append(gone, l.ID)
		}
		saved++
	}
	if saved == 0 {
		return commands.Invalid("this receipt has none of those lines")
	}
	if err := rememberPicks(ctx, tx, p.ID, lines, picks); err != nil {
		return err
	}
	return finishCommit(ctx, tx, p.ID, user, gone)
}

// saveLine does what was picked for a line and records it. A pick that no
// longer holds (the item was ticked, put away or used meanwhile) falls back
// to keeping the price. It reports whether the line's product was deleted, so
// it couldn't be added.
func (s *Service) saveLine(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID, h header, l line, pick SaveLine, user *uuid.UUID) (missing bool, err error) {
	var (
		at, on  = h.boughtAt(ctx)
		mine    = l // the line, with how much of it is for this kitchen
		state   = StateRecorded
		product = l.Product
		stock   = l.Items
		shop    = l.ShopItem
	)
	if pick.Count != nil {
		mine.Count = *pick.Count
	}
	if pick.Qty != nil {
		mine.Qty, mine.Unit, mine.AmountKind = pick.Qty, pick.Unit, "exact"
	}
	// The list item the line stands for: already ticked, or crossed off now.
	var itemProduct *uuid.UUID
	if l.ShopItem != nil {
		if err := tx.QueryRow(ctx, `SELECT product_id FROM shopping_item WHERE id = $1`, *l.ShopItem).Scan(&itemProduct); err != nil {
			return false, err
		}
	}
	switch {
	case pick.Action == ActionAmount && l.ShopItem != nil && len(l.Items) == 1 && l.Items[0] == *pick.StockItemID:
		ok, err := inventory.CorrectAmount(ctx, tx, hh, l.Items[0], EventID(l.ID, "receipt"), *pick.Qty, *pick.Unit, capture)
		if err != nil {
			return false, err
		}
		if ok {
			state = StateAdded
			if err := shopping.CorrectPurchase(ctx, tx, hh, *l.ShopItem, nil, *pick.Qty, *pick.Unit); err != nil {
				return false, err
			}
		}
	case pick.Action == ActionTick && l.ShopItem == nil:
		open := false
		err := tx.QueryRow(ctx, `SELECT product_id, true FROM shopping_item WHERE id = $1 AND household_id = $2
			AND deleted_at IS NULL AND checked_at IS NULL AND stock_item_id IS NULL FOR UPDATE`, *pick.ShoppingItemID, hh).Scan(&itemProduct, &open)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return false, err
		}
		if !open {
			break // ticked or removed meanwhile
		}
		of := mine
		if itemProduct != nil {
			of.Product = itemProduct // it stays what the list calls it
		}
		id, ok, err := s.kitchenProduct(ctx, tx, hh, of)
		if err != nil {
			return false, err
		}
		if !ok {
			missing = true
			break
		}
		if stock, err = addLine(ctx, tx, hh, capture, mine, id, on, at, h.Store); err != nil {
			return false, err
		}
		if _, err := tx.Exec(ctx, `UPDATE shopping_item SET checked_at = $2, checked_by = $3, stock_item_id = $4 WHERE id = $1`,
			*pick.ShoppingItemID, at, user, stock[0]); err != nil {
			return false, err
		}
		state, shop = StateAdded, pick.ShoppingItemID
		if product == nil {
			product = &id
		}
	case pick.Action == ActionAdd && l.ShopItem == nil:
		id, ok, err := s.kitchenProduct(ctx, tx, hh, mine)
		if err != nil {
			return false, err
		}
		if !ok {
			missing = true
			break
		}
		if stock, err = addLine(ctx, tx, hh, capture, mine, id, on, at, h.Store); err != nil {
			return false, err
		}
		state, product = StateAdded, &id
	}
	// A guessed line that stands for a list item is that item's product: its
	// price history belongs there. What the user or memory said stays.
	if itemProduct != nil && shop != nil && l.Source != "user" && l.Source != "memory" {
		product = itemProduct
	}
	if product != nil && l.Raw != "" && (shop != nil || state == StateAdded || l.Source == "user") {
		// Deleted products aren't learned: the line would never match again.
		if ok, err := exists(ctx, tx, `SELECT 1 FROM product WHERE id = $1 AND deleted_at IS NULL`, *product); err != nil {
			return false, err
		} else if ok {
			if err := s.d.Aliases.LearnReceiptLine(ctx, tx, hh, h.Store, l.Raw, *product); err != nil {
				return false, err
			}
		}
	}
	if stock == nil {
		stock = []uuid.UUID{}
	}
	_, err = tx.Exec(ctx, `UPDATE capture_line SET state = $2, product_id = $3, stock_item_ids = $4, shopping_item_id = $5 WHERE id = $1`,
		l.ID, state, product, stock, shop)
	return missing, err
}

// kitchenProduct is the product a line puts in the kitchen; ok is false when
// there is none to add: deleted, or the line has no name yet.
func (s *Service) kitchenProduct(ctx context.Context, tx pgx.Tx, hh uuid.UUID, l line) (uuid.UUID, bool, error) {
	if !included(l) {
		return uuid.Nil, false, nil
	}
	return s.product(ctx, tx, hh, l)
}
