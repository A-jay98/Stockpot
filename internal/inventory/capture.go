package inventory

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
)

// Stock changes other packages make inside their own commands (capture
// commit and undo). They share the inventory internals rather than
// re-dispatching commands, as "I cooked this" does.

// StockIn is a new stock item: inventory.stock.add after the product is
// known, and what a capture commit adds per line.
type StockIn struct {
	Item, Event, Product, Location uuid.UUID
	Amount
	// ExpiresOn nil: estimated from food rules, unless ExpiryKind is
	// ExpiryNone (the user says it doesn't expire). ExpiryKind "estimated"
	// without a date: the user says it does expire (the product unlearns
	// no-expiry), estimate it.
	ExpiresOn  *time.Time
	ExpiryKind *string
	OpenedOn   *time.Time
	Source     string
	Note       *string
	// On is the local date the food came in.
	On time.Time
	// CaptureLine and Capture link the item and its event to a capture.
	CaptureLine, Capture *uuid.UUID
}

// AddStock inserts in as a live item of the household with its add event and
// returns the expiry it got. The location must be live (else Gone).
func AddStock(ctx context.Context, tx pgx.Tx, hh uuid.UUID, in StockIn) (*time.Time, error) {
	if !addSources[in.Source] {
		return nil, commands.Invalid("source must be manual, shopping, capture or cook")
	}
	if err := in.validate(false); err != nil {
		return nil, err
	}
	loc, err := locationKind(ctx, tx, hh, in.Location)
	if err != nil {
		return nil, err
	}
	expires, kind := in.ExpiresOn, in.ExpiryKind
	none := expires == nil && kind != nil && *kind == ExpiryNone
	expiring := expires == nil && kind != nil && *kind == "estimated"
	if expires != nil && (kind == nil || *kind == ExpiryNone || *kind == "estimated") {
		kind = ptr("best_before")
	}
	if none || expiring {
		if err := LearnNoExpiry(ctx, tx, hh, in.Product, none); err != nil {
			return nil, err
		}
	}
	if !none && expires == nil {
		c, err := LoadChain(ctx, tx, hh, in.Product)
		if err != nil {
			return nil, err
		}
		d, ok := Estimate(c, OpAdd, loc, in.On)
		if in.OpenedOn != nil && loc != Freezer {
			if o, ook := Estimate(c, OpOpen, loc, *in.OpenedOn); ook && (!ok || o.Before(d)) {
				d, ok = o, true
			}
		}
		switch {
		case ok:
			expires, kind = &d, ptr("estimated")
		case c.NoExpiry():
			kind = ptr(ExpiryNone)
		default:
			kind = nil
		}
	}
	var frozen *time.Time
	if loc == Freezer {
		frozen = &in.On
	}
	if err := insertItem(ctx, tx, hh, newItem{
		ID: in.Item, Product: in.Product, Location: in.Location, Amount: in.Amount,
		ExpiresOn: expires, ExpiryKind: kind, OpenedOn: in.OpenedOn, FrozenOn: frozen, Source: in.Source, Note: in.Note,
		CaptureLine: in.CaptureLine,
	}); err != nil {
		return nil, err
	}
	if err := writeEvent(ctx, tx, hh, event{
		ID: in.Event, Item: in.Item, Kind: "add", Delta: delta(false, in.Quantity, in.Portions), Unit: in.Unit, To: &in.Location, Capture: in.Capture,
	}); err != nil {
		return nil, err
	}
	return expires, Restocked(ctx, tx, hh, in.Item)
}

// UndoCaptureItem takes back an item a capture added, unless someone used,
// moved or changed it since (an event not written by the capture): then it
// is real stock and stays. It reports whether the item was removed; one that
// is already gone counts as kept.
func UndoCaptureItem(ctx context.Context, tx pgx.Tx, hh, capture, item, eventID uuid.UUID) (bool, error) {
	var (
		loc      *uuid.UUID
		qty      *string
		portions *int
	)
	err := tx.QueryRow(ctx, `SELECT location_id, quantity::text, portions FROM stock_item
		WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL FOR UPDATE`, item, hh).Scan(&loc, &qty, &portions)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var later bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM stock_event e
		WHERE e.stock_item_id = $1 AND e.capture_id IS DISTINCT FROM $2 AND NOT `+untouchedEvent+`)`, item, capture).Scan(&later); err != nil {
		return false, err
	}
	if later {
		return false, nil
	}
	if err := finish(ctx, tx, item); err != nil {
		return false, err
	}
	if err := writeEvent(ctx, tx, hh, event{
		ID: eventID, Item: item, Kind: "discard", Delta: delta(true, qty, portions), From: loc, Reason: ptr("capture_undo"), Capture: &capture,
	}); err != nil {
		return false, err
	}
	return true, relow(ctx, tx, hh, item)
}

// UndoAdd takes back an item a shopping tick put away, unless anything
// happened to it since (any event besides its add). It reports whether the
// item was removed.
func UndoAdd(ctx context.Context, tx pgx.Tx, hh, item, eventID uuid.UUID) (bool, error) {
	if ok, err := untouched(ctx, tx, hh, item); err != nil || !ok {
		return false, err
	}
	if err := unmerge(ctx, tx, hh, item); err != nil {
		return false, err
	}
	var (
		loc      *uuid.UUID
		qty      *string
		portions *int
	)
	if err := tx.QueryRow(ctx, `SELECT location_id, quantity::text, portions FROM stock_item WHERE id = $1`, item).Scan(&loc, &qty, &portions); err != nil {
		return false, err
	}
	if err := finish(ctx, tx, item); err != nil {
		return false, err
	}
	// "capture_undo": an undone add, so it is neither waste nor restorable.
	if err := writeEvent(ctx, tx, hh, event{
		ID: eventID, Item: item, Kind: "discard", Delta: delta(true, qty, portions), From: loc, Reason: ptr("capture_undo"),
	}); err != nil {
		return false, err
	}
	return true, relow(ctx, tx, hh, item)
}

// CorrectAmount gives an item the amount a receipt says it was bought in (a
// shopping trip's item put away before its receipt was read: "was × 2" →
// "3 lb"). Only an exact-amount item nobody has used, moved or changed since
// it was added is corrected; it reports whether it changed.
func CorrectAmount(ctx context.Context, tx pgx.Tx, hh, item, eventID uuid.UUID, qty, unit string, capture uuid.UUID) (bool, error) {
	if ok, err := untouched(ctx, tx, hh, item); err != nil || !ok {
		return false, err
	}
	// The receipt is about what was bought, not what it joined.
	if err := unmerge(ctx, tx, hh, item); err != nil {
		return false, err
	}
	changed, err := correctAmount(ctx, tx, hh, item, eventID, qty, unit, capture)
	if err != nil {
		return false, err
	}
	return changed, Merge(ctx, tx, hh, item)
}

func correctAmount(ctx context.Context, tx pgx.Tx, hh, item, eventID uuid.UUID, qty, unit string, capture uuid.UUID) (bool, error) {
	var (
		kind    string
		cur     *string
		curUnit *string
	)
	if err := tx.QueryRow(ctx, `SELECT amount_kind, quantity::text, unit FROM stock_item WHERE id = $1`, item).Scan(&kind, &cur, &curUnit); err != nil {
		return false, err
	}
	if kind != "exact" {
		return false, nil
	}
	next := Amount{Kind: "exact", Quantity: &qty, Unit: &unit}
	if err := next.validate(false); err != nil {
		return false, nil // an amount the receipt got wrong: keep what was put away
	}
	var same bool
	if err := tx.QueryRow(ctx, `SELECT $1::text IS NOT DISTINCT FROM $3::text AND $2::text::numeric IS NOT DISTINCT FROM $4::text::numeric`,
		unit, qty, curUnit, cur).Scan(&same); err != nil {
		return false, err
	}
	if same {
		return false, nil
	}
	// The change in the item's unit; unknown when the unit changed too.
	var d *string
	if cur != nil && curUnit != nil && *curUnit == unit {
		if err := tx.QueryRow(ctx, `SELECT ($1::text::numeric - $2::text::numeric)::text`, qty, *cur).Scan(&d); err != nil {
			return false, err
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE stock_item SET quantity = $2::text::numeric, unit = $3 WHERE id = $1`, item, qty, unit); err != nil {
		return false, err
	}
	return true, writeEvent(ctx, tx, hh, event{
		ID: eventID, Item: item, Kind: "adjust", Delta: d, Unit: &unit, Reason: ptr("receipt"), Capture: &capture,
	})
}

// RestoreAmount undoes CorrectAmount: the item gets back the amount it was
// added with. It reports false, changing nothing, when the item is gone or
// was used, moved or changed since.
func RestoreAmount(ctx context.Context, tx pgx.Tx, hh, capture, item, eventID uuid.UUID) (bool, error) {
	var live bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM stock_item WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL)`, item, hh).Scan(&live); err != nil || !live {
		return false, err
	}
	var corrected, touched bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(bool_or(kind = 'adjust' AND capture_id IS NOT DISTINCT FROM $2), false),
			coalesce(bool_or(kind <> 'add' AND (kind <> 'adjust' OR capture_id IS DISTINCT FROM $2) AND NOT `+untouchedEvent+`), false)
		FROM stock_event e WHERE stock_item_id = $1`, item, capture).Scan(&corrected, &touched); err != nil {
		return false, err
	}
	if touched {
		return false, nil
	}
	if !corrected {
		return true, nil
	}
	if err := unmerge(ctx, tx, hh, item); err != nil {
		return false, err
	}
	var qty, unit *string
	err := tx.QueryRow(ctx, `UPDATE stock_item s SET quantity = e.delta, unit = e.unit
		FROM (SELECT delta, unit FROM stock_event WHERE stock_item_id = $1 AND kind = 'add' ORDER BY rev LIMIT 1) e
		WHERE s.id = $1 RETURNING s.quantity::text, s.unit`, item).Scan(&qty, &unit)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := writeEvent(ctx, tx, hh, event{
		ID: eventID, Item: item, Kind: "adjust", Unit: unit, Reason: ptr("undo"), Capture: &capture,
	}); err != nil {
		return false, err
	}
	return true, Merge(ctx, tx, hh, item)
}
