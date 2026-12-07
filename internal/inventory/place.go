package inventory

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/identity"
)

// Where things go when put away without a pick. The web mirrors this in
// features/inventory/place.ts.

// HomeKind is the kind of location a product usually goes in: its own
// default, else the nearest ingredient's (so برنج linked to rice goes where
// rice goes), else its category's (the product's own, else the ingredient's).
func HomeKind(ctx context.Context, tx pgx.Tx, hh, product uuid.UUID) (*string, error) {
	var kind *string
	err := tx.QueryRow(ctx, `
		WITH RECURSIVE up AS (
			SELECT i.id, i.parent_id, i.default_location_kind, i.category_id, 0 AS depth
			FROM ingredient i JOIN product p ON p.ingredient_id = i.id WHERE p.id = $1
			UNION ALL
			SELECT i.id, i.parent_id, i.default_location_kind, i.category_id, up.depth + 1
			FROM ingredient i JOIN up ON i.id = up.parent_id WHERE up.depth < 12
		)
		SELECT coalesce(
			p.default_location_kind,
			(SELECT default_location_kind FROM up WHERE default_location_kind IS NOT NULL ORDER BY depth LIMIT 1),
			(SELECT c.default_location_kind FROM category c
			 WHERE c.id = coalesce(p.category_id, (SELECT category_id FROM up WHERE category_id IS NOT NULL ORDER BY depth LIMIT 1))))
		FROM product p WHERE p.id = $1 AND p.household_id = $2`, product, hh).Scan(&kind)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return kind, err
}

// HomeLocation is where a product goes when nobody picked a spot: the
// acting user's last put-away spot for it, else a location of its usual kind
// (HomeKind; "other" falls back to a pantry), else the household's first.
// It is nil when the household has no location.
func HomeLocation(ctx context.Context, tx pgx.Tx, hh, product uuid.UUID) (*uuid.UUID, LocationKind, error) {
	var (
		id   *uuid.UUID
		kind LocationKind
		user *uuid.UUID
	)
	if pr := identity.PrincipalFrom(ctx); pr != nil {
		user = &pr.UserID
	}
	home, err := HomeKind(ctx, tx, hh, product)
	if err != nil {
		return id, kind, err
	}
	err = tx.QueryRow(ctx, `SELECT l.id, l.kind FROM location l
		WHERE l.household_id = $1 AND l.deleted_at IS NULL
		ORDER BY l.id = (SELECT location_id FROM location_pref
		                 WHERE household_id = $1 AND user_id = $2 AND product_id = $3 AND deleted_at IS NULL) DESC NULLS LAST,
		         coalesce(l.kind = $4, false) DESC,
		         coalesce($4 = 'other' AND l.kind = 'pantry', false) DESC,
		         l.sort, l.created_at
		LIMIT 1`, hh, user, product, home).Scan(&id, &kind)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, "", nil
	}
	return id, kind, err
}

// RememberPlace records the acting user's put-away pick for a product, so
// the next put-away starts there.
func RememberPlace(ctx context.Context, tx pgx.Tx, hh, product, location uuid.UUID) error {
	pr := identity.PrincipalFrom(ctx)
	if pr == nil {
		return nil
	}
	_, err := tx.Exec(ctx, `INSERT INTO location_pref (household_id, user_id, product_id, location_id) VALUES ($1, $2, $3, $4)
		ON CONFLICT (household_id, user_id, product_id) DO UPDATE SET location_id = EXCLUDED.location_id, deleted_at = NULL
		WHERE location_pref.location_id IS DISTINCT FROM EXCLUDED.location_id OR location_pref.deleted_at IS NOT NULL`,
		hh, pr.UserID, product, location)
	return err
}
