package shopping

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

// Shopping for the meal plan (architecture-meal-planning §8). The plan only
// ever changes or removes rows it added and nobody has ticked or edited.

const (
	maxPlanKey     = 250
	maxPlanEntries = 100
	maxPlanChanges = 300
)

// PlanChange updates one row the plan manages; absent fields stay.
type PlanChange struct {
	ID   uuid.UUID   `json:"id"`
	Qty  Opt[string] `json:"qty"`
	Unit Opt[string] `json:"unit"`
	// PlanEntryIDs are the entries the row is now for.
	PlanEntryIDs *[]uuid.UUID `json:"planEntryIds"`
	// PlanManaged false keeps the row as the user's own.
	PlanManaged *bool `json:"planManaged"`
}

// PlanDecline is the full list of plan keys not to buy for an entry.
type PlanDecline struct {
	EntryID uuid.UUID `json:"entryId"`
	Keys    []string  `json:"keys"`
}

// PlanApply is plan.list.apply: what was chosen in "Shop for the plan".
type PlanApply struct {
	ListID   uuid.UUID     `json:"listId"`
	Adds     []ItemAdd     `json:"adds"`
	Changes  []PlanChange  `json:"changes"`
	Removes  []uuid.UUID   `json:"removes"`
	Declines []PlanDecline `json:"declines"`
}

func checkPlanKey(k string) error {
	if k == "" || len([]rune(k)) > maxPlanKey {
		return commands.Invalid("plan key must be 1-%d characters", maxPlanKey)
	}
	return nil
}

// planEntries keeps the ids that are this household's entries (removed ones
// included, so a queued command survives a removal elsewhere). Another
// household's entry is refused.
func planEntries(ctx context.Context, tx pgx.Tx, hh uuid.UUID, ids []uuid.UUID) ([]uuid.UUID, error) {
	if len(ids) > maxPlanEntries {
		return nil, commands.Invalid("too many plan entries")
	}
	out := []uuid.UUID{}
	for _, id := range ids {
		var owner uuid.UUID
		err := tx.QueryRow(ctx, `SELECT household_id FROM plan_entry WHERE id = $1`, id).Scan(&owner)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return nil, err
		case owner != hh:
			return nil, commands.Invalid("unknown plan entry")
		default:
			out = append(out, id)
		}
	}
	return out, nil
}

func undecline(ctx context.Context, tx pgx.Tx, hh uuid.UUID, key string, entries []uuid.UUID) error {
	_, err := tx.Exec(ctx, `UPDATE plan_entry SET declined_keys = array_remove(declined_keys, $3)
		WHERE household_id = $1 AND id = ANY($2) AND $3 = ANY(declined_keys)`, hh, entries, key)
	return err
}

func (h *handlers) planApply(ctx context.Context, tx pgx.Tx, p PlanApply) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if len(p.Adds)+len(p.Changes)+len(p.Removes)+len(p.Declines) > maxPlanChanges {
		return commands.Invalid("too many changes")
	}
	ok, err := exists(ctx, tx, `SELECT 1 FROM shopping_list WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, p.ListID, hh)
	if err != nil {
		return err
	}
	if !ok {
		return commands.Gone("list no longer exists")
	}
	for _, a := range p.Adds {
		if err := h.planAdd(ctx, tx, hh, p.ListID, a); err != nil {
			return err
		}
	}
	for _, c := range p.Changes {
		if err := planChange(ctx, tx, hh, p.ListID, c); err != nil {
			return err
		}
	}
	// Not through itemDelete: a row no longer needed declines nothing.
	if _, err := tx.Exec(ctx, `UPDATE shopping_item SET deleted_at = now()
		WHERE id = ANY($1) AND household_id = $2 AND list_id = $3 AND deleted_at IS NULL AND checked_at IS NULL AND plan_managed`,
		p.Removes, hh, p.ListID); err != nil {
		return err
	}
	// Last: an add above clears declines, and these are the full new lists.
	for _, d := range p.Declines {
		if len(d.Keys) > maxPlanEntries {
			return commands.Invalid("too many plan keys")
		}
		for _, k := range d.Keys {
			if err := checkPlanKey(k); err != nil {
				return err
			}
		}
		if _, err := planEntries(ctx, tx, hh, []uuid.UUID{d.EntryID}); err != nil {
			return err
		}
		keys := d.Keys
		if keys == nil {
			keys = []string{}
		}
		if _, err := tx.Exec(ctx, `UPDATE plan_entry SET declined_keys = $3 WHERE id = $1 AND household_id = $2`, d.EntryID, hh, keys); err != nil {
			return err
		}
	}
	return nil
}

// planAdd adds a row, unless the list already has an unticked one for the
// same plan key (another phone applied the same review): that one is updated.
func (h *handlers) planAdd(ctx context.Context, tx pgx.Tx, hh, list uuid.UUID, a ItemAdd) error {
	if a.PlanKey == nil {
		return commands.Invalid("an add needs a plan key")
	}
	if err := checkPlanKey(*a.PlanKey); err != nil {
		return err
	}
	a.ListID = list
	plan := "plan"
	a.Origin, a.RecipeID, a.OriginStockID = &plan, nil, nil

	var id uuid.UUID
	err := tx.QueryRow(ctx, `SELECT id FROM shopping_item
		WHERE list_id = $1 AND household_id = $2 AND plan_key = $3 AND deleted_at IS NULL AND checked_at IS NULL
		ORDER BY plan_managed DESC, created_at, id LIMIT 1`, list, hh, *a.PlanKey).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return h.itemAdd(ctx, tx, a)
	}
	if err != nil {
		return err
	}
	entries, err := planEntries(ctx, tx, hh, a.PlanEntryIDs)
	if err != nil {
		return err
	}
	if err := checkItemRefs(ctx, tx, hh, &ItemFields{Qty: a.Qty, Unit: a.Unit}); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE shopping_item SET plan_entry_ids = $2,
		qty = CASE WHEN plan_managed AND $3::text IS NOT NULL THEN $3::text::numeric ELSE qty END,
		unit = CASE WHEN plan_managed AND $3::text IS NOT NULL THEN $4 ELSE unit END
		WHERE id = $1`, id, entries, a.Qty.Value, a.Unit.Value); err != nil {
		return err
	}
	return undecline(ctx, tx, hh, *a.PlanKey, entries)
}

// planChange skips a row that is gone, ticked or no longer the plan's.
func planChange(ctx context.Context, tx pgx.Tx, hh, list uuid.UUID, c PlanChange) error {
	f := ItemFields{Qty: c.Qty, Unit: c.Unit}
	if err := checkItemRefs(ctx, tx, hh, &f); err != nil {
		return err
	}
	cols, args := itemCols(&f, []any{c.ID, hh, list})
	if c.PlanEntryIDs != nil {
		entries, err := planEntries(ctx, tx, hh, *c.PlanEntryIDs)
		if err != nil {
			return err
		}
		args = append(args, entries)
		cols = append(cols, fmt.Sprintf("plan_entry_ids = $%d", len(args)))
	}
	if c.PlanManaged != nil {
		args = append(args, *c.PlanManaged)
		cols = append(cols, fmt.Sprintf("plan_managed = $%d", len(args)))
	}
	if len(cols) == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, fmt.Sprintf(`UPDATE shopping_item SET %s
		WHERE id = $1 AND household_id = $2 AND list_id = $3 AND deleted_at IS NULL AND checked_at IS NULL AND plan_managed`,
		strings.Join(cols, ", ")), args...)
	return err
}
