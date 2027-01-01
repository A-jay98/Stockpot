package capture

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
)

// Undoing a receipt puts it back in review with the same choices picked, so
// one wrong line is fixed and the receipt saved again. Until then its prices
// don't count. Mirrored in web/src/features/capture/reopen.ts.

// rememberPicks keeps what was picked per line in summary.picks. A count that
// is simply all the receipt has is left out: it follows the line if its count
// is corrected later.
func rememberPicks(ctx context.Context, tx pgx.Tx, capture uuid.UUID, lines []line, picks map[uuid.UUID]SaveLine) error {
	out := map[uuid.UUID]SaveLine{}
	for _, l := range lines {
		p, ok := picks[l.ID]
		if !ok {
			continue
		}
		all := 0
		for _, o := range lines {
			if _, saved := picks[o.ID]; saved && (o.ID == l.ID || sameThing(o, l)) {
				all += max(o.Count, 1)
			}
		}
		if p.Count != nil && *p.Count == all {
			p.Count = nil
		}
		out[l.ID] = p
	}
	return putPicks(ctx, tx, capture, out)
}

func putPicks(ctx context.Context, tx pgx.Tx, capture uuid.UUID, picks map[uuid.UUID]SaveLine) error {
	js, err := json.Marshal(picks)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE capture SET summary = (summary - 'kept') || jsonb_build_object('picks', $2::jsonb) WHERE id = $1`, capture, js)
	return err
}

func sameThing(a, b line) bool {
	return a.Product != nil && b.Product != nil && *a.Product == *b.Product && or(a.Qty, "0") == or(b.Qty, "0") && or(a.Unit, "") == or(b.Unit, "")
}

// reopen puts an undone receipt back in review. Each line is replaced by a
// copy (ReopenedID), except those in stays: their stock was used or changed
// since, so they stay added with what is left of it and can't add it twice.
func reopen(ctx context.Context, tx pgx.Tx, hh, capture uuid.UUID, stays map[uuid.UUID][]uuid.UUID, kept []byte) error {
	rows, err := tx.Query(ctx, `SELECT `+lineCols+` FROM capture_line
		WHERE capture_id = $1 AND deleted_at IS NULL AND state IN ('added', 'recorded') ORDER BY n`, capture)
	if err != nil {
		return err
	}
	lines, err := scanLines(rows)
	if err != nil {
		return err
	}
	saved := struct {
		Picks map[uuid.UUID]SaveLine `json:"picks"`
	}{}
	var summary []byte
	if err := tx.QueryRow(ctx, `SELECT summary FROM capture WHERE id = $1`, capture).Scan(&summary); err != nil {
		return err
	}
	if err := json.Unmarshal(summary, &saved); err != nil {
		return err
	}
	picks := map[uuid.UUID]SaveLine{}
	for _, l := range lines {
		if items, ok := stays[l.ID]; ok {
			if _, err := tx.Exec(ctx, `UPDATE capture_line SET stock_item_ids = $2 WHERE id = $1`, l.ID, items); err != nil {
				return err
			}
			continue
		}
		pick, ok := saved.Picks[l.ID]
		if !ok { // saved before picks were kept
			if pick.Action, err = didTo(ctx, tx, l); err != nil {
				return err
			}
		}
		id := ReopenedID(l.ID)
		pick.ID = id
		picks[id] = pick
		// Every column as it was, whatever the table has, but these.
		if _, err := tx.Exec(ctx, `INSERT INTO capture_line SELECT (jsonb_populate_record(l, jsonb_build_object(
				'id', $2::uuid, 'stock_item_ids', '[]'::jsonb, 'shopping_item_id', NULL,
				'state', CASE WHEN l.product_id IS NULL AND coalesce(l.name, '') = '' THEN 'needs_you' ELSE 'proposed' END))).*
			FROM capture_line l WHERE l.id = $1`, l.ID, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE capture_line SET deleted_at = now() WHERE id = $1`, l.ID); err != nil {
			return err
		}
	}
	if len(picks) == 0 {
		return commands.Invalid("everything from this receipt was used or changed since, so there is nothing to undo")
	}
	if err := putPicks(ctx, tx, capture, picks); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE capture SET status = 'review', committed_at = NULL, committed_by = NULL,
		summary = summary || jsonb_build_object('kept', $2::jsonb) WHERE id = $1`, capture, kept); err != nil {
		return err
	}
	if err := Reconcile(ctx, tx, hh, capture); err != nil {
		return err
	}
	return refreshSummary(ctx, tx, capture)
}

// didTo is the action that left a saved line as it is.
func didTo(ctx context.Context, tx pgx.Tx, l line) (string, error) {
	if l.State != StateAdded {
		return ActionPrice, nil
	}
	if fixed, err := amountOnly(ctx, tx, l); err != nil || fixed {
		return ActionAmount, err
	}
	if l.ShopItem != nil {
		return ActionTick, nil
	}
	return ActionAdd, nil
}
