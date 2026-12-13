package identity

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/db/dbq"
)

// FamilyMember is one person in a household, as the admin sees them.
type FamilyMember struct {
	ID          uuid.UUID
	DisplayName string
	Role        string
	Status      string
	JoinedAt    time.Time
	LastSeenAt  *time.Time
}

// Family is a household with what the admin Families page shows.
type Family struct {
	ID         uuid.UUID
	Name       string
	CreatedAt  time.Time
	CreatedBy  *uuid.UUID
	DisabledAt *time.Time
	// LastActiveAt is the latest use of any session in the household.
	LastActiveAt   *time.Time
	Members        []FamilyMember
	PendingInvites int
	KitchenItems   int
	ListItems      int
	Recipes        int
}

// AdminListFamilies lists every household with its people, activity and
// size, most recently active first.
func (s *Service) AdminListFamilies(ctx context.Context) ([]Family, error) {
	if _, err := requireAdmin(ctx); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT h.id, h.name, h.created_at, h.created_by, h.disabled_at,
		(SELECT max(se.last_seen_at) FROM session se WHERE se.household_id = h.id),
		(SELECT count(*) FROM invite i WHERE i.household_id = h.id AND i.accepted_at IS NULL
			AND i.revoked_at IS NULL AND i.expires_at > now())::int,
		(SELECT count(*) FROM stock_item x WHERE x.household_id = h.id AND x.deleted_at IS NULL)::int,
		(SELECT count(*) FROM shopping_item x WHERE x.household_id = h.id AND x.deleted_at IS NULL)::int,
		(SELECT count(*) FROM recipe x WHERE x.household_id = h.id AND x.deleted_at IS NULL AND x.saved)::int
		FROM household h`)
	if err != nil {
		return nil, err
	}
	fams, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Family, error) {
		var f Family
		err := r.Scan(&f.ID, &f.Name, &f.CreatedAt, &f.CreatedBy, &f.DisabledAt, &f.LastActiveAt,
			&f.PendingInvites, &f.KitchenItems, &f.ListItems, &f.Recipes)
		f.Members = []FamilyMember{}
		return f, err
	})
	if err != nil {
		return nil, err
	}
	rows, err = s.pool.Query(ctx, `SELECT m.household_id, u.id, u.display_name, m.role, u.status, m.created_at,
		(SELECT max(se.last_seen_at) FROM session se WHERE se.user_id = u.id AND se.household_id = m.household_id)
		FROM membership m JOIN app_user u ON u.id = m.user_id
		ORDER BY m.role = 'owner' DESC, m.created_at, u.id`)
	if err != nil {
		return nil, err
	}
	byHH := map[uuid.UUID][]FamilyMember{}
	_, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (struct{}, error) {
		var hh uuid.UUID
		var m FamilyMember
		if err := r.Scan(&hh, &m.ID, &m.DisplayName, &m.Role, &m.Status, &m.JoinedAt, &m.LastSeenAt); err != nil {
			return struct{}{}, err
		}
		byHH[hh] = append(byHH[hh], m)
		return struct{}{}, nil
	})
	if err != nil {
		return nil, err
	}
	for i := range fams {
		if ms := byHH[fams[i].ID]; ms != nil {
			fams[i].Members = ms
		}
	}
	sortFamilies(fams)
	return fams, nil
}

// sortFamilies orders by last activity (never-used last), then name.
func sortFamilies(fs []Family) {
	at := func(f Family) time.Time {
		if f.LastActiveAt == nil {
			return time.Time{}
		}
		return *f.LastActiveAt
	}
	slices.SortFunc(fs, func(a, b Family) int {
		if c := at(b).Compare(at(a)); c != 0 {
			return c
		}
		return strings.Compare(a.Name, b.Name)
	})
}

// AdminSetFamilyDisabled pauses or resumes a household. Paused households
// keep their data; members can't open them until resumed. An admin can't
// pause a household they belong to.
func (s *Service) AdminSetFamilyDisabled(ctx context.Context, id uuid.UUID, disabled bool) error {
	p, err := requireAdmin(ctx)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.q.WithTx(tx)
		before, err := lockHousehold(ctx, tx, id)
		if err != nil {
			return err
		}
		if disabled == (before.DisabledAt != nil) {
			return nil
		}
		if disabled {
			if _, err := q.GetMembership(ctx, dbq.GetMembershipParams{UserID: p.UserID, HouseholdID: id}); err == nil {
				return ErrOwnHousehold
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
		}
		params := dbq.SetHouseholdDisabledParams{ID: id}
		action := "household.enable"
		if disabled {
			now := s.now()
			params.DisabledAt, params.DisabledBy = &now, &p.UserID
			action = "household.disable"
		}
		if _, err := q.SetHouseholdDisabled(ctx, params); err != nil {
			return err
		}
		return audit.Record(ctx, tx, action, audit.HouseholdTarget(id),
			map[string]any{"disabled": !disabled}, map[string]any{"disabled": disabled})
	})
}
