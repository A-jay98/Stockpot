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
	return expires, writeEvent(ctx, tx, hh, event{
		ID: in.Event, Item: in.Item, Kind: "add", Delta: delta(false, in.Quantity, in.Portions), Unit: in.Unit, To: &in.Location, Capture: in.Capture,
	})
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
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM stock_event
		WHERE stock_item_id = $1 AND capture_id IS DISTINCT FROM $2)`, item, capture).Scan(&later); err != nil {
		return false, err
	}
	if later {
		return false, nil
	}
	if err := finish(ctx, tx, item); err != nil {
		return false, err
	}
	return true, writeEvent(ctx, tx, hh, event{
		ID: eventID, Item: item, Kind: "discard", Delta: delta(true, qty, portions), From: loc, Reason: ptr("capture_undo"), Capture: &capture,
	})
}
