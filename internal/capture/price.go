package capture

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

// PriceFix is capture.price.fix: correct one price in an item's history. It
// touches the saved receipt's line only, never the kitchen, the list or a
// recorded purchase.
type PriceFix struct {
	ID uuid.UUID `json:"id"`
	// PaidCents is what the line really cost, money off included; null goes
	// back to what the receipt says.
	PaidCents Opt[int]    `json:"paidCents"`
	Qty       Opt[string] `json:"qty"`
	Unit      Opt[string] `json:"unit"`
	Count     Opt[int]    `json:"count"`
	// ProductID moves the price to another item, for a line matched wrongly.
	ProductID *uuid.UUID `json:"productId"`
	// State: ok (it is right, however odd), out (leave it out) or null.
	State Opt[string] `json:"state"`
}

func (s *Service) priceFix(ctx context.Context, tx pgx.Tx, p PriceFix) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	var (
		kind, status, state, raw string
		store                    *uuid.UUID
	)
	err = tx.QueryRow(ctx, `SELECT c.kind, c.status, l.state, l.raw, c.store_id
		FROM capture_line l JOIN capture c ON c.id = l.capture_id
		WHERE l.id = $1 AND l.household_id = $2 AND l.deleted_at IS NULL AND c.deleted_at IS NULL
		FOR UPDATE OF l`, p.ID, hh).Scan(&kind, &status, &state, &raw, &store)
	if errors.Is(err, pgx.ErrNoRows) {
		return commands.Gone("this price no longer exists")
	}
	if err != nil {
		return err
	}
	if kind != KindReceipt || status != StatusCommitted || (state != StateAdded && state != StateRecorded) {
		return commands.Invalid("only prices of a saved receipt can be fixed")
	}

	var cols []string
	args := []any{p.ID}
	set := func(col, cast string, v any) {
		args = append(args, v)
		cols = append(cols, fmt.Sprintf("%s = $%d%s", col, len(args), cast))
	}
	if p.PaidCents.Set {
		if v := p.PaidCents.Value; v != nil && (*v < 0 || *v > 1_000_000) {
			return commands.Invalid("price out of range")
		}
		set("paid_cents", "", p.PaidCents.Value)
	}
	if p.Qty.Set {
		q, err := checkQty(p.Qty.Value)
		if err != nil {
			return err
		}
		set("qty", "::text::numeric", q)
	}
	if p.Unit.Set {
		if err := checkUnit(p.Unit.Value); err != nil {
			return err
		}
		set("unit", "", p.Unit.Value)
	}
	if p.Count.Set {
		c := or(p.Count.Value, 1)
		if c < 1 || c > maxCount {
			return commands.Invalid("count must be 1-%d", maxCount)
		}
		set("count", "", c)
	}
	if p.State.Set {
		if v := p.State.Value; v != nil && *v != "ok" && *v != "out" {
			return commands.Invalid("state must be ok or out")
		}
		set("price_state", "", p.State.Value)
	}
	if p.ProductID != nil {
		if err := checkOwned(ctx, tx, hh, "product", p.ProductID, "product"); err != nil {
			return err
		}
		set("product_id", "", *p.ProductID)
		set("match_source", "", "user")
		set("match_confidence", "", float32(1))
		if raw != "" { // the next receipt gets it right
			if err := s.d.Aliases.LearnReceiptLine(ctx, tx, hh, store, raw, *p.ProductID); err != nil {
				return err
			}
		}
	}
	if len(cols) == 0 {
		return nil
	}
	_, err = tx.Exec(ctx, "UPDATE capture_line SET "+strings.Join(cols, ", ")+" WHERE id = $1", args...)
	return err
}
