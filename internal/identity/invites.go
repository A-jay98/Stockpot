package identity

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/db/dbq"
)

// Invite statuses, derived from the row.
const (
	InvitePending  = "pending"
	InviteAccepted = "accepted"
	InviteRevoked  = "revoked"
	InviteExpired  = "expired"
)

// Invite kinds.
const (
	// InviteJoin adds the invitee to an existing household.
	InviteJoin = "join"
	// InviteFamily (admins only) makes the invitee the owner of a new
	// household they name when accepting.
	InviteFamily = "family"
)

// Invite is an invite as its household's owners and admins see it.
type Invite struct {
	ID   uuid.UUID
	Kind string
	// HouseholdID is uuid.Nil for a family invite until it is accepted.
	HouseholdID   uuid.UUID
	HouseholdName string
	Role          string
	Note          string
	CreatedBy     uuid.UUID
	CreatedByName string
	CreatedAt     time.Time
	ExpiresAt     time.Time
	AcceptedAt    *time.Time
	AcceptedBy    *uuid.UUID
	Status        string
}

// NewInvite is a created invite with its one-time code. The code is shown
// once; only its hash is stored.
type NewInvite struct {
	Invite
	Code string
	URL  string
}

// InviteInfo is what an invitee may see before accepting.
type InviteInfo struct {
	Kind          string
	HouseholdName string
	Role          string
	ExpiresAt     time.Time
}

func inviteStatus(accepted, revoked *time.Time, expires, now time.Time) string {
	switch {
	case accepted != nil:
		return InviteAccepted
	case revoked != nil:
		return InviteRevoked
	case !expires.After(now):
		return InviteExpired
	}
	return InvitePending
}

// manageable checks the caller may manage household's invites and returns
// them. household uuid.Nil means the caller's active household.
func (s *Service) manageable(ctx context.Context, household uuid.UUID) (*Principal, uuid.UUID, error) {
	p, err := requireActive(ctx)
	if err != nil {
		return nil, uuid.Nil, err
	}
	if household == uuid.Nil {
		if p.HouseholdID == uuid.Nil {
			return nil, uuid.Nil, ErrNoHousehold
		}
		household = p.HouseholdID
	}
	if p.IsAdmin() {
		if _, err := s.q.GetHousehold(ctx, household); errors.Is(err, pgx.ErrNoRows) {
			return nil, uuid.Nil, ErrNotFound
		} else if err != nil {
			return nil, uuid.Nil, err
		}
		return p, household, nil
	}
	m, err := s.q.GetMembershipHousehold(ctx, dbq.GetMembershipHouseholdParams{UserID: p.UserID, HouseholdID: household})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, uuid.Nil, ErrForbidden
	}
	if err != nil {
		return nil, uuid.Nil, err
	}
	if !CanManageHousehold(p, m.Role) {
		return nil, uuid.Nil, ErrForbidden
	}
	if m.DisabledAt != nil {
		return nil, uuid.Nil, ErrHouseholdDisabled
	}
	return p, household, nil
}

// CreateInvite makes a single-use invite to household (uuid.Nil: the
// caller's active one) with the given household role. Owners can't invite
// past household.max_people (people plus pending invites); admins can.
func (s *Service) CreateInvite(ctx context.Context, household uuid.UUID, role, note string) (NewInvite, error) {
	if role != HouseholdOwner && role != HouseholdMember {
		return NewInvite{}, &ValidationError{Field: "role", Msg: "must be owner or member"}
	}
	note, err := cleanNote(note)
	if err != nil {
		return NewInvite{}, err
	}
	p, household, err := s.manageable(ctx, household)
	if err != nil {
		return NewInvite{}, err
	}
	return s.createInvite(ctx, p, InviteJoin, household, role, note)
}

// CreateFamilyInvite (admins) makes a single-use invite for someone to start
// their own household and own it.
func (s *Service) CreateFamilyInvite(ctx context.Context, note string) (NewInvite, error) {
	p, err := requireAdmin(ctx)
	if err != nil {
		return NewInvite{}, err
	}
	note, err = cleanNote(note)
	if err != nil {
		return NewInvite{}, err
	}
	return s.createInvite(ctx, p, InviteFamily, uuid.Nil, HouseholdOwner, note)
}

func cleanNote(note string) (string, error) {
	note = strings.TrimSpace(note)
	if utf8.RuneCountInString(note) > 200 {
		return "", &ValidationError{Field: "note", Msg: "must be at most 200 characters"}
	}
	return note, nil
}

func (s *Service) createInvite(ctx context.Context, p *Principal, kind string, household uuid.UUID, role, note string) (NewInvite, error) {
	code, hash := randomToken(16)
	expires := s.now().Add(time.Duration(InviteDays.Get(s.settings)) * 24 * time.Hour)
	var out NewInvite
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.q.WithTx(tx)
		var hh *uuid.UUID
		name := ""
		if kind == InviteJoin {
			hh = &household
			row, err := lockHousehold(ctx, tx, household)
			if err != nil {
				return err
			}
			name = row.Name
			if !p.IsAdmin() {
				seats, err := q.CountHouseholdSeats(ctx, household)
				if err != nil {
					return err
				}
				if int(seats) >= MaxPeople.Get(s.settings) {
					return ErrHouseholdFull
				}
			}
		}
		row, err := q.CreateInvite(ctx, dbq.CreateInviteParams{
			ID: uuid.Must(uuid.NewV7()), CodeHash: hash, Kind: kind, HouseholdID: hh,
			Role: role, Note: note, CreatedBy: p.UserID, ExpiresAt: expires,
		})
		if err != nil {
			return err
		}
		out = NewInvite{
			Invite: Invite{
				ID: row.ID, Kind: kind, HouseholdID: household, HouseholdName: name, Role: role, Note: note,
				CreatedBy: p.UserID, CreatedByName: p.DisplayName, CreatedAt: row.CreatedAt,
				ExpiresAt: row.ExpiresAt, Status: InvitePending,
			},
			Code: code,
			// The code travels in the fragment, so it never reaches a server
			// or proxy log.
			URL: s.publicURL.JoinPath("invite").String() + "#" + code,
		}
		after := map[string]any{"kind": kind, "role": role, "note": note, "expiresAt": row.ExpiresAt}
		if hh != nil {
			after["householdId"] = household
		}
		return audit.Record(ctx, tx, "invite.create", audit.InviteTarget(row.ID), nil, after)
	})
	return out, err
}

// lockHousehold locks a household row for the rest of tx, so seat counts
// can't race.
func lockHousehold(ctx context.Context, tx pgx.Tx, id uuid.UUID) (dbq.Household, error) {
	var h dbq.Household
	err := tx.QueryRow(ctx, `SELECT id, name, disabled_at FROM household WHERE id = $1 FOR UPDATE`, id).
		Scan(&h.ID, &h.Name, &h.DisabledAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return h, ErrNotFound
	}
	return h, err
}

// ListInvites lists invites of household (uuid.Nil: the caller's active one).
// Admins may pass all=true for every household.
func (s *Service) ListInvites(ctx context.Context, household uuid.UUID, all bool) ([]Invite, error) {
	var filter *uuid.UUID
	if all {
		if _, err := requireAdmin(ctx); err != nil {
			return nil, err
		}
	} else {
		_, hh, err := s.manageable(ctx, household)
		if err != nil {
			return nil, err
		}
		filter = &hh
	}
	rows, err := s.q.ListInvites(ctx, filter)
	if err != nil {
		return nil, err
	}
	now := s.now()
	out := make([]Invite, len(rows))
	for i, r := range rows {
		out[i] = Invite{
			ID: r.ID, Kind: r.Kind, HouseholdID: deref(r.HouseholdID), HouseholdName: r.HouseholdName, Role: r.Role, Note: r.Note,
			CreatedBy: r.CreatedBy, CreatedByName: r.CreatedByName, CreatedAt: r.CreatedAt, ExpiresAt: r.ExpiresAt,
			AcceptedAt: r.AcceptedAt, AcceptedBy: r.AcceptedBy,
			Status: inviteStatus(r.AcceptedAt, r.RevokedAt, r.ExpiresAt, now),
		}
	}
	return out, nil
}

// RevokeInvite cancels a pending invite.
func (s *Service) RevokeInvite(ctx context.Context, id uuid.UUID) error {
	inv, err := s.q.GetInvite(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	var manage error
	if inv.HouseholdID == nil {
		_, manage = requireAdmin(ctx)
	} else {
		_, _, manage = s.manageable(ctx, *inv.HouseholdID)
	}
	if err := manage; err != nil {
		if errors.Is(err, ErrForbidden) {
			return ErrNotFound // don't confirm other households' invites exist
		}
		return err
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := s.q.WithTx(tx).RevokeInvite(ctx, id); errors.Is(err, pgx.ErrNoRows) {
			return ErrInviteInvalid
		} else if err != nil {
			return err
		}
		return audit.Record(ctx, tx, "invite.revoke", audit.InviteTarget(id), map[string]any{"status": InvitePending}, map[string]any{"status": InviteRevoked})
	})
}

// validInvite finds a usable invite by code.
func (s *Service) validInvite(ctx context.Context, q *dbq.Queries, code string) (dbq.GetInviteByCodeHashRow, error) {
	code = strings.TrimSpace(code)
	if code == "" || len(code) > 64 {
		return dbq.GetInviteByCodeHashRow{}, ErrInviteInvalid
	}
	inv, err := q.GetInviteByCodeHash(ctx, hashToken(code))
	if errors.Is(err, pgx.ErrNoRows) {
		return inv, ErrInviteInvalid
	}
	if err != nil {
		return inv, err
	}
	if inviteStatus(inv.AcceptedAt, inv.RevokedAt, inv.ExpiresAt, s.now()) != InvitePending {
		return inv, ErrInviteInvalid
	}
	return inv, nil
}

// InspectInvite tells an invitee what they are joining.
func (s *Service) InspectInvite(ctx context.Context, code string) (InviteInfo, error) {
	inv, err := s.validInvite(ctx, s.q, code)
	if err != nil {
		return InviteInfo{}, err
	}
	return InviteInfo{Kind: inv.Kind, HouseholdName: inv.HouseholdName, Role: inv.Role, ExpiresAt: inv.ExpiresAt}, nil
}

type inviteContext struct {
	InviteID    uuid.UUID `json:"inviteId"`
	DisplayName string    `json:"displayName"`
	FamilyName  string    `json:"familyName,omitempty"`
}

// familyNameFor checks the new household's name a family invite needs.
func familyNameFor(kind, name string) (string, error) {
	if kind != InviteFamily {
		return "", nil
	}
	return cleanName("familyName", name)
}

// BeginAcceptInvite starts enrolling a new user's passkey for an invite.
// familyName names the new household of a family invite.
func (s *Service) BeginAcceptInvite(ctx context.Context, code, displayName, familyName string) (CeremonyStart, error) {
	inv, err := s.validInvite(ctx, s.q, code)
	if err != nil {
		return CeremonyStart{}, err
	}
	displayName, err = cleanName("displayName", displayName)
	if err != nil {
		return CeremonyStart{}, err
	}
	familyName, err = familyNameFor(inv.Kind, familyName)
	if err != nil {
		return CeremonyStart{}, err
	}
	ch, err := s.enroller.BeginEnroll(ctx, EnrollStart{Name: displayName, DisplayName: displayName})
	if err != nil {
		return CeremonyStart{}, err
	}
	return s.startCeremony(ctx, purposeInvite, s.enroller, ch, inviteContext{InviteID: inv.ID, DisplayName: displayName, FamilyName: familyName})
}

// admit joins user to an invite's household, or for a family invite creates
// the household they own, and marks the invite used. It returns the
// household and role. The invite must be locked and pending.
func (s *Service) admit(ctx context.Context, tx pgx.Tx, inv dbq.Invite, user uuid.UUID, familyName string) (uuid.UUID, string, error) {
	q := s.q.WithTx(tx)
	var household uuid.UUID
	if inv.Kind == InviteFamily {
		name, err := familyNameFor(inv.Kind, familyName)
		if err != nil {
			return uuid.Nil, "", err
		}
		hh, err := q.CreateHousehold(ctx, dbq.CreateHouseholdParams{ID: uuid.Must(uuid.NewV7()), Name: name, CreatedBy: &user})
		if err != nil {
			return uuid.Nil, "", err
		}
		household = hh.ID
		actx := audit.WithActor(ctx, user, household)
		if err := audit.Record(actx, tx, "household.create", audit.HouseholdTarget(household), nil,
			map[string]any{"name": name, "inviteId": inv.ID}); err != nil {
			return uuid.Nil, "", err
		}
	} else {
		household = deref(inv.HouseholdID)
		hh, err := lockHousehold(ctx, tx, household)
		if err != nil {
			return uuid.Nil, "", err
		}
		if hh.DisabledAt != nil {
			return uuid.Nil, "", ErrHouseholdDisabled
		}
		if _, err := q.GetMembership(ctx, dbq.GetMembershipParams{UserID: user, HouseholdID: household}); err == nil {
			return uuid.Nil, "", ErrAlreadyMember
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return uuid.Nil, "", err
		}
		// Invites an admin made may go past the cap; owners' may not.
		creator, err := q.GetUser(ctx, inv.CreatedBy)
		if err != nil {
			return uuid.Nil, "", err
		}
		if creator.SystemRole != SystemAdmin {
			n, err := q.CountHouseholdMembers(ctx, household)
			if err != nil {
				return uuid.Nil, "", err
			}
			if int(n) >= MaxPeople.Get(s.settings) {
				return uuid.Nil, "", ErrHouseholdFull
			}
		}
	}
	if err := q.AddMembership(ctx, dbq.AddMembershipParams{UserID: user, HouseholdID: household, Role: inv.Role}); err != nil {
		return uuid.Nil, "", err
	}
	if err := q.AcceptInvite(ctx, dbq.AcceptInviteParams{ID: inv.ID, AcceptedBy: &user}); err != nil {
		return uuid.Nil, "", err
	}
	return household, inv.Role, nil
}

// lockPendingInvite locks an invite and checks it can still be used.
func (s *Service) lockPendingInvite(ctx context.Context, q *dbq.Queries, id uuid.UUID) (dbq.Invite, error) {
	inv, err := q.LockInvite(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return inv, ErrInviteInvalid
	}
	if err != nil {
		return inv, err
	}
	if inviteStatus(inv.AcceptedAt, inv.RevokedAt, inv.ExpiresAt, s.now()) != InvitePending {
		return inv, ErrInviteInvalid
	}
	return inv, nil
}

// FinishAcceptInvite creates the invited user, joins them to the household
// (or creates the one a family invite gives them) and signs them in. Users
// from a family invite an admin made are active at once; others wait for
// approval unless auth.invite_requires_approval is off.
func (s *Service) FinishAcceptInvite(ctx context.Context, ceremony uuid.UUID, response json.RawMessage, label string) (SessionToken, error) {
	var ic inviteContext
	row, p, err := s.takeCeremony(ctx, ceremony, purposeInvite, &ic)
	if err != nil {
		return SessionToken{}, err
	}
	var tok SessionToken
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.q.WithTx(tx)
		inv, err := s.lockPendingInvite(ctx, q, ic.InviteID)
		if err != nil {
			return err
		}
		ident, err := p.FinishEnroll(ctx, EnrollFinish{State: row.State, Response: response, Label: label, Tx: tx})
		if err != nil {
			return err
		}
		params := dbq.CreateUserParams{
			ID: uuid.Must(uuid.NewV7()), DisplayName: ic.DisplayName, Status: StatusPending, SystemRole: SystemUser,
		}
		if inv.Kind == InviteFamily || !InviteRequiresApproval.Get(s.settings) {
			// The inviter vouched for them (family invites come from an admin).
			now := s.now()
			params.Status, params.ApprovedAt, params.ApprovedBy = StatusActive, &now, &inv.CreatedBy
		}
		user, err := q.CreateUser(ctx, params)
		if err != nil {
			return err
		}
		if err := s.link(ctx, q, user.ID, ident); err != nil {
			return err
		}
		household, role, err := s.admit(ctx, tx, inv, user.ID, ic.FamilyName)
		if err != nil {
			return err
		}
		actx := audit.WithActor(ctx, user.ID, household)
		if err := audit.Record(actx, tx, "invite.accept", audit.InviteTarget(inv.ID), nil,
			map[string]any{"user": userAudit(user), "householdId": household, "role": role, "kind": inv.Kind}); err != nil {
			return err
		}
		if err := audit.Record(actx, tx, "auth.passkey.add", audit.UserTarget(user.ID), nil, map[string]any{"provider": ident.Provider}); err != nil {
			return err
		}
		tok, err = s.createSession(actx, q, user, household, ident.Provider)
		return err
	})
	return tok, err
}

// JoinWithInvite adds the signed-in caller to an invite's household (or
// gives them the new household of a family invite, named familyName) and
// makes it their active one.
func (s *Service) JoinWithInvite(ctx context.Context, code, familyName string) (Me, error) {
	p, err := requireActive(ctx)
	if err != nil {
		return Me{}, err
	}
	found, err := s.validInvite(ctx, s.q, code)
	if err != nil {
		return Me{}, err
	}
	if _, err := familyNameFor(found.Kind, familyName); err != nil {
		return Me{}, err
	}
	var household uuid.UUID
	var role string
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.q.WithTx(tx)
		inv, err := s.lockPendingInvite(ctx, q, found.ID)
		if err != nil {
			return err
		}
		if household, role, err = s.admit(ctx, tx, inv, p.UserID, familyName); err != nil {
			return err
		}
		if err := q.SetSessionHousehold(ctx, dbq.SetSessionHouseholdParams{ID: p.SessionID, HouseholdID: &household}); err != nil {
			return err
		}
		return audit.Record(ctx, tx, "invite.accept", audit.InviteTarget(inv.ID), nil,
			map[string]any{"userId": p.UserID, "householdId": household, "role": role, "kind": inv.Kind})
	})
	if err != nil {
		return Me{}, err
	}
	p.HouseholdID, p.HouseholdRole = household, role
	return s.Me(ctx)
}

func deref[T any](p *T) T {
	var zero T
	if p == nil {
		return zero
	}
	return *p
}
