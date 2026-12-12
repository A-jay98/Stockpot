package shopping

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

// PresenceSet is shopping.presence.set: the user's "Show when I'm shopping"
// opt-in for the active household (architecture-ux-aplus §7, §8). It applies
// to their open trip right away, so turning it off mid-trip hides them.
type PresenceSet struct {
	Share bool `json:"share"`
}

func (h *handlers) presenceSet(ctx context.Context, tx pgx.Tx, p PresenceSet) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	pr := identity.PrincipalFrom(ctx)
	if pr == nil {
		return commands.Forbidden("presence needs a signed-in user")
	}
	tag, err := tx.Exec(ctx, `UPDATE membership SET share_shopping_presence = $3, updated_at = now()
		WHERE user_id = $1 AND household_id = $2`, pr.UserID, hh, p.Share)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return commands.Forbidden("not a member of this household")
	}
	_, err = tx.Exec(ctx, `UPDATE shopping_trip SET shared = $3
		WHERE household_id = $1 AND user_id = $2 AND finished_at IS NULL AND deleted_at IS NULL AND shared IS DISTINCT FROM $3`,
		hh, pr.UserID, p.Share)
	return err
}
