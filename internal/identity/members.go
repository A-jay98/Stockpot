package identity

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Member is one member of a household, as other members see them.
type Member struct {
	ID          uuid.UUID
	DisplayName string
	Role        string
	// SharesShopping: they opted in to "Show when I'm shopping".
	SharesShopping bool
}

// Members lists the active household's members, oldest membership first, so
// members can see who added what to the shared list.
func (s *Service) Members(ctx context.Context) ([]Member, error) {
	hh, err := HouseholdID(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT u.id, u.display_name, m.role, m.share_shopping_presence
		FROM membership m JOIN app_user u ON u.id = m.user_id
		WHERE m.household_id = $1
		ORDER BY m.created_at, u.id`, hh)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Member, error) {
		var m Member
		err := r.Scan(&m.ID, &m.DisplayName, &m.Role, &m.SharesShopping)
		return m, err
	})
}
