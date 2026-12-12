package shopping

import (
	"context"
	"errors"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

// Shopping trips (architecture-m3 §8): one open trip per user, at a store.
// Ticks inside a trip carry its id; finishing a trip teaches the store's
// walking order (store_category_order) from the order of those ticks.

// OrderAlpha is the weight of the newest trip when blending walking orders.
const OrderAlpha = 0.3

// TripIdle is how long a trip may go without a tick before the job finishes it.
const TripIdle = 3 * time.Hour

// TripStart is shopping.trip.start.
type TripStart struct {
	ID      uuid.UUID  `json:"id"`
	ListID  *uuid.UUID `json:"listId"`
	StoreID *uuid.UUID `json:"storeId"`
}

// TripSetStore is shopping.trip.set_store.
type TripSetStore struct {
	ID      uuid.UUID  `json:"id"`
	StoreID *uuid.UUID `json:"storeId"`
}

func checkStore(ctx context.Context, tx pgx.Tx, hh uuid.UUID, store *uuid.UUID) error {
	if store == nil {
		return nil
	}
	ok, err := exists(ctx, tx, `SELECT 1 FROM store WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, *store, hh)
	if err != nil {
		return err
	}
	if !ok {
		return commands.Invalid("unknown store")
	}
	return nil
}

func (h *handlers) tripStart(ctx context.Context, tx pgx.Tx, p TripStart) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	pr := identity.PrincipalFrom(ctx)
	if pr == nil {
		return commands.Forbidden("a trip needs a signed-in user")
	}
	if err := checkStore(ctx, tx, hh, p.StoreID); err != nil {
		return err
	}
	if p.ListID != nil {
		ok, err := exists(ctx, tx, `SELECT 1 FROM shopping_list WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, *p.ListID, hh)
		if err != nil {
			return err
		}
		if !ok {
			return commands.Invalid("unknown list")
		}
	}
	ok, err := exists(ctx, tx, `SELECT 1 FROM shopping_trip WHERE id = $1`, p.ID)
	if err != nil {
		return err
	}
	if ok { // a replay
		return commands.CheckOwned(ctx, tx, "shopping_trip", p.ID, hh)
	}
	at := commands.ClientTime(ctx)
	// One open trip per user: starting a new one finishes the others.
	rows, err := tx.Query(ctx, `SELECT id FROM shopping_trip
		WHERE household_id = $1 AND user_id = $2 AND finished_at IS NULL AND deleted_at IS NULL`, hh, pr.UserID)
	if err != nil {
		return err
	}
	open, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return err
	}
	for _, id := range open {
		if _, err := FinishTrip(ctx, tx, hh, id, at); err != nil {
			return err
		}
	}
	// The trip is shared (others see "<name> is shopping at <store>") only if the user opted in.
	_, err = tx.Exec(ctx, `INSERT INTO shopping_trip (id, household_id, store_id, list_id, user_id, started_at, shared)
		VALUES ($1, $2, $3, $4, $5, $6, coalesce((SELECT share_shopping_presence FROM membership
			WHERE user_id = $5 AND household_id = $2), false))`, p.ID, hh, p.StoreID, p.ListID, pr.UserID, at)
	return err
}

func (h *handlers) tripFinish(ctx context.Context, tx pgx.Tx, p IDPayload) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	ok, err := exists(ctx, tx, `SELECT 1 FROM shopping_trip WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, p.ID, hh)
	if err != nil {
		return err
	}
	if !ok {
		return commands.Gone("trip no longer exists")
	}
	_, err = FinishTrip(ctx, tx, hh, p.ID, commands.ClientTime(ctx))
	return err
}

func (h *handlers) tripSetStore(ctx context.Context, tx pgx.Tx, p TripSetStore) error {
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return err
	}
	if err := checkStore(ctx, tx, hh, p.StoreID); err != nil {
		return err
	}
	ok, err := exists(ctx, tx, `SELECT 1 FROM shopping_trip WHERE id = $1 AND household_id = $2 AND deleted_at IS NULL`, p.ID, hh)
	if err != nil {
		return err
	}
	if !ok {
		return commands.Gone("trip no longer exists")
	}
	// A finished trip already taught its store: a late switch leaves it as it was.
	_, err = tx.Exec(ctx, `UPDATE shopping_trip SET store_id = $2 WHERE id = $1 AND finished_at IS NULL`, p.ID, p.StoreID)
	return err
}

// FinishTrip closes an open trip at `at` and teaches its store the walking
// order of the trip's ticks. It reports whether it closed the trip: finishing
// a finished trip does nothing.
func FinishTrip(ctx context.Context, tx pgx.Tx, hh, trip uuid.UUID, at time.Time) (bool, error) {
	var store *uuid.UUID
	err := tx.QueryRow(ctx, `UPDATE shopping_trip SET finished_at = greatest($3, started_at)
		WHERE id = $1 AND household_id = $2 AND finished_at IS NULL AND deleted_at IS NULL
		RETURNING store_id`, trip, hh, at).Scan(&store)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil || store == nil {
		return err == nil, err
	}
	return true, learnOrder(ctx, tx, hh, trip, *store)
}

// learnOrder blends the trip's category order into the store's.
func learnOrder(ctx context.Context, tx pgx.Tx, hh, trip, store uuid.UUID) error {
	// Items put away (and so deleted) after the trip still tell the order.
	rows, err := tx.Query(ctx, `SELECT coalesce(s.category_id, p.category_id)
		FROM shopping_item s LEFT JOIN product p ON p.id = s.product_id
		WHERE s.trip_id = $1 AND s.household_id = $2 AND s.checked_at IS NOT NULL
		ORDER BY s.checked_at, s.id`, trip, hh)
	if err != nil {
		return err
	}
	cats, err := pgx.CollectRows(rows, pgx.RowTo[*uuid.UUID])
	if err != nil {
		return err
	}
	ranks := WalkingRanks(cats)
	if len(ranks) == 0 {
		return nil
	}
	ids := make([]uuid.UUID, 0, len(ranks))
	pos := make([]float64, 0, len(ranks))
	for id, r := range ranks {
		ids, pos = append(ids, id), append(pos, r)
	}
	_, err = tx.Exec(ctx, `INSERT INTO store_category_order (household_id, store_id, category_id, position)
		SELECT $1, $2, u.id, u.pos FROM unnest($3::uuid[], $4::float8[]) AS u(id, pos)
		ON CONFLICT (store_id, category_id) WHERE deleted_at IS NULL
		DO UPDATE SET position = store_category_order.position * (1 - $5::float8) + $5::float8 * EXCLUDED.position`,
		hh, store, ids, pos, OrderAlpha)
	return err
}

// WalkingRanks turns the categories of a trip's ticks, in tick order, into
// each category's median position in the trip, scaled to 0..1 so trips of
// different lengths blend evenly. Uncategorised ticks keep their place but
// teach nothing; a trip that touched fewer than two categories says nothing
// about order and gives no ranks.
func WalkingRanks(cats []*uuid.UUID) map[uuid.UUID]float64 {
	if len(cats) < 2 {
		return nil
	}
	at := map[uuid.UUID][]float64{}
	last := float64(len(cats) - 1)
	for i, c := range cats {
		if c != nil {
			at[*c] = append(at[*c], float64(i)/last)
		}
	}
	if len(at) < 2 {
		return nil
	}
	out := make(map[uuid.UUID]float64, len(at))
	for c, rs := range at {
		sort.Float64s(rs)
		m := rs[len(rs)/2]
		if len(rs)%2 == 0 {
			m = (rs[len(rs)/2-1] + rs[len(rs)/2]) / 2
		}
		out[c] = m
	}
	return out
}
