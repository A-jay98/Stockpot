package identity

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/db/dbq"
)

// Membership is one of a user's households.
type Membership struct {
	HouseholdID uuid.UUID
	Name        string
	Role        string
	// Disabled: an admin paused the household.
	Disabled bool
}

// UserDetail is a user with their households.
type UserDetail struct {
	dbq.AppUser
	Households []Membership
	// Linked: the user has signed in with the identity provider (set on
	// admin listings only).
	Linked bool
}

// Me is the caller's account.
type Me struct {
	UserDetail
	ActiveHouseholdID uuid.UUID
	// MaxPeople is household.max_people.
	MaxPeople int
}

// Me returns the caller's account and households.
func (s *Service) Me(ctx context.Context) (Me, error) {
	p := PrincipalFrom(ctx)
	if p == nil {
		return Me{}, ErrUnauthenticated
	}
	d, err := s.userDetail(ctx, s.q, p.UserID)
	if err != nil {
		return Me{}, err
	}
	return Me{UserDetail: d, ActiveHouseholdID: p.HouseholdID, MaxPeople: MaxPeople.Get(s.settings)}, nil
}

// SwitchHousehold makes household the caller's active one for this session.
func (s *Service) SwitchHousehold(ctx context.Context, household uuid.UUID) (Me, error) {
	p, err := requireActive(ctx)
	if err != nil {
		return Me{}, err
	}
	m, err := s.q.GetMembershipHousehold(ctx, dbq.GetMembershipHouseholdParams{UserID: p.UserID, HouseholdID: household})
	if errors.Is(err, pgx.ErrNoRows) {
		return Me{}, ErrNotFound
	}
	if err != nil {
		return Me{}, err
	}
	if m.DisabledAt != nil {
		return Me{}, ErrHouseholdDisabled
	}
	if err := s.q.SetSessionHousehold(ctx, dbq.SetSessionHouseholdParams{ID: p.SessionID, HouseholdID: &household}); err != nil {
		return Me{}, err
	}
	p.HouseholdID, p.HouseholdRole = household, m.Role
	return s.Me(ctx)
}

// StartFamily creates a household the caller owns and makes it active.
// Only someone with no family yet may; the rest get invited.
func (s *Service) StartFamily(ctx context.Context, name string) (Me, error) {
	p, err := requireActive(ctx)
	if err != nil {
		return Me{}, err
	}
	name, err = cleanName("name", name)
	if err != nil {
		return Me{}, err
	}
	var household uuid.UUID
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.q.WithTx(tx)
		// Lock the user so two taps can't make two families.
		if _, err := q.GetUserForUpdate(ctx, p.UserID); err != nil {
			return err
		}
		ms, err := q.ListMembershipsForUser(ctx, p.UserID)
		if err != nil {
			return err
		}
		if len(ms) > 0 {
			return ErrHasFamily
		}
		hh, err := q.CreateHousehold(ctx, dbq.CreateHouseholdParams{ID: uuid.Must(uuid.NewV7()), Name: name, CreatedBy: &p.UserID})
		if err != nil {
			return err
		}
		household = hh.ID
		if err := q.AddMembership(ctx, dbq.AddMembershipParams{UserID: p.UserID, HouseholdID: household, Role: HouseholdOwner}); err != nil {
			return err
		}
		if err := q.SetSessionHousehold(ctx, dbq.SetSessionHouseholdParams{ID: p.SessionID, HouseholdID: &household}); err != nil {
			return err
		}
		actx := audit.WithActor(ctx, p.UserID, household)
		return audit.Record(actx, tx, "household.create", audit.HouseholdTarget(household), nil, map[string]any{"name": name})
	})
	if err != nil {
		return Me{}, err
	}
	p.HouseholdID, p.HouseholdRole = household, HouseholdOwner
	return s.Me(ctx)
}

func (s *Service) userDetail(ctx context.Context, q *dbq.Queries, id uuid.UUID) (UserDetail, error) {
	u, err := q.GetUser(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return UserDetail{}, ErrNotFound
	}
	if err != nil {
		return UserDetail{}, err
	}
	ms, err := q.ListMembershipsForUser(ctx, id)
	if err != nil {
		return UserDetail{}, err
	}
	d := UserDetail{AppUser: u, Households: make([]Membership, len(ms))}
	for i, m := range ms {
		d.Households[i] = Membership{HouseholdID: m.HouseholdID, Name: m.HouseholdName, Role: m.Role, Disabled: m.DisabledAt != nil}
	}
	return d, nil
}

// --- admin: users ------------------------------------------------------------------

// AdminListUsers lists users, newest first, optionally by status.
func (s *Service) AdminListUsers(ctx context.Context, status string) ([]UserDetail, error) {
	if _, err := requireAdmin(ctx); err != nil {
		return nil, err
	}
	var st *string
	if status != "" {
		st = &status
	}
	users, err := s.q.ListUsers(ctx, st)
	if err != nil {
		return nil, err
	}
	ids := make([]uuid.UUID, len(users))
	for i, u := range users {
		ids[i] = u.ID
	}
	ms, err := s.q.ListMembershipsForUsers(ctx, ids)
	if err != nil {
		return nil, err
	}
	byUser := map[uuid.UUID][]Membership{}
	for _, m := range ms {
		byUser[m.UserID] = append(byUser[m.UserID], Membership{HouseholdID: m.HouseholdID, Name: m.HouseholdName, Role: m.Role, Disabled: m.DisabledAt != nil})
	}
	linked := map[uuid.UUID]bool{}
	if s.provider != nil {
		ls, err := s.q.ListLinkedUserIDs(ctx, dbq.ListLinkedUserIDsParams{Provider: s.provider.ID(), UserIds: ids})
		if err != nil {
			return nil, err
		}
		for _, id := range ls {
			linked[id] = true
		}
	}
	out := make([]UserDetail, len(users))
	for i, u := range users {
		out[i] = UserDetail{AppUser: u, Households: byUser[u.ID], Linked: linked[u.ID]}
		if out[i].Households == nil {
			out[i].Households = []Membership{}
		}
	}
	return out, nil
}

// UserUpdate changes a user. Nil fields stay as they are. The system role
// comes from the identity provider's groups, so it isn't edited here.
type UserUpdate struct {
	Status *string // active | disabled
}

// adminLockID serializes changes that could remove the last admin.
const adminLockID int64 = 0x73746f636b61646d // "stockadm"

// AdminUpdateUser enables or disables a user. Disabling signs them out
// everywhere. At least one active admin remains.
func (s *Service) AdminUpdateUser(ctx context.Context, id uuid.UUID, up UserUpdate) (UserDetail, error) {
	if _, err := requireAdmin(ctx); err != nil {
		return UserDetail{}, err
	}
	if up.Status != nil && *up.Status != StatusActive && *up.Status != StatusDisabled {
		return UserDetail{}, &ValidationError{Field: "status", Msg: "must be active or disabled"}
	}
	var out UserDetail
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", adminLockID); err != nil {
			return err
		}
		q := s.q.WithTx(tx)
		before, err := q.GetUserForUpdate(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		after := before
		wasActiveAdmin := before.Status == StatusActive && before.SystemRole == SystemAdmin
		if up.Status != nil && *up.Status != after.Status {
			if after, err = q.SetUserStatus(ctx, dbq.SetUserStatusParams{ID: id, Status: *up.Status}); err != nil {
				return err
			}
			if *up.Status == StatusDisabled {
				if _, err := q.RevokeSessionsForUser(ctx, id); err != nil {
					return err
				}
			}
		}
		if wasActiveAdmin && (after.Status != StatusActive || after.SystemRole != SystemAdmin) {
			n, err := q.CountActiveAdmins(ctx)
			if err != nil {
				return err
			}
			if n == 0 {
				return ErrLastAdmin
			}
		}
		for _, change := range []struct {
			changed bool
			action  string
		}{
			{before.Status != after.Status && after.Status == StatusDisabled, "user.disable"},
			{before.Status != after.Status && after.Status == StatusActive, "user.enable"},
		} {
			if change.changed {
				if err := audit.Record(ctx, tx, change.action, audit.UserTarget(id), userAudit(before), userAudit(after)); err != nil {
					return err
				}
			}
		}
		out, err = s.userDetail(ctx, q, id)
		return err
	})
	return out, err
}

// AdminRemoveUser takes someone who never signed in with the identity
// provider (an account from before Pocket ID) out of every family,
// disables them and signs them out. Their family's data stays. This frees
// their seat so the person can be invited again with Pocket ID.
func (s *Service) AdminRemoveUser(ctx context.Context, id uuid.UUID) (UserDetail, error) {
	if _, err := requireAdmin(ctx); err != nil {
		return UserDetail{}, err
	}
	var out UserDetail
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", adminLockID); err != nil {
			return err
		}
		q := s.q.WithTx(tx)
		before, err := q.GetUserForUpdate(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if s.provider != nil {
			linked, err := q.UserLinked(ctx, dbq.UserLinkedParams{UserID: id, Provider: s.provider.ID()})
			if err != nil {
				return err
			}
			if linked {
				return ErrUserLinked
			}
		}
		households, err := q.DeleteMembershipsForUser(ctx, id)
		if err != nil {
			return err
		}
		after := before
		if before.Status != StatusDisabled {
			if after, err = q.SetUserStatus(ctx, dbq.SetUserStatusParams{ID: id, Status: StatusDisabled}); err != nil {
				return err
			}
		}
		if _, err := q.RevokeSessionsForUser(ctx, id); err != nil {
			return err
		}
		if before.Status == StatusActive && before.SystemRole == SystemAdmin {
			n, err := q.CountActiveAdmins(ctx)
			if err != nil {
				return err
			}
			if n == 0 {
				return ErrLastAdmin
			}
		}
		if err := audit.Record(ctx, tx, "user.remove", audit.UserTarget(id),
			map[string]any{"user": userAudit(before), "householdIds": households}, map[string]any{"user": userAudit(after)}); err != nil {
			return err
		}
		out, err = s.userDetail(ctx, q, id)
		return err
	})
	return out, err
}

// AdminListHouseholds lists every household.
func (s *Service) AdminListHouseholds(ctx context.Context) ([]dbq.ListHouseholdsRow, error) {
	if _, err := requireAdmin(ctx); err != nil {
		return nil, err
	}
	return s.q.ListHouseholds(ctx)
}
