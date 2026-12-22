package identity

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/db/dbq"
	"github.com/a-jay98/stockpot/internal/reqctx"
	"github.com/a-jay98/stockpot/internal/settings"
)

// Service is the identity core: it runs sign-ins through the provider, maps
// identities to users, and owns users, households, invites and sessions.
type Service struct {
	pool     *pgxpool.Pool
	q        *dbq.Queries
	settings *settings.Store
	// provider signs people in; nil until sign-in is configured.
	provider Provider
	// signups mints signup links for invitees; nil when not configured.
	signups    SignupTokens
	groups     Groups
	publicURL  *url.URL
	accountURL string
	now        func() time.Time
}

// Groups names the provider groups that grant access.
type Groups struct {
	// Users may sign in. Admins may too, and are system admins.
	Users, Admins string
	// UsersID is the users group's id at the provider, given to signup
	// tokens so a new account lands in it.
	UsersID string
}

// Deps configure a Service.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	// Provider signs people in (Pocket ID). Nil: sign-in answers
	// signin_not_configured.
	Provider Provider
	// Signups mints signup links for invitees new to the provider. Nil:
	// invitees must already have an account.
	Signups SignupTokens
	Groups  Groups
	// AccountURL is where people manage their account (name, passkeys) at
	// the provider; shown in the app.
	AccountURL string
	// PublicURL builds invite links.
	PublicURL *url.URL
}

// NewService returns the identity core.
func NewService(d Deps) (*Service, error) {
	if d.Pool == nil || d.Settings == nil || d.PublicURL == nil {
		return nil, errors.New("identity: Pool, Settings and PublicURL are required")
	}
	if d.Groups.Users == "" || d.Groups.Admins == "" {
		return nil, errors.New("identity: Groups.Users and Groups.Admins are required")
	}
	if d.Signups != nil && d.Groups.UsersID == "" {
		return nil, errors.New("identity: Groups.UsersID is required with Signups")
	}
	return &Service{
		pool:       d.Pool,
		q:          dbq.New(d.Pool),
		settings:   d.Settings,
		provider:   d.Provider,
		signups:    d.Signups,
		groups:     d.Groups,
		publicURL:  d.PublicURL,
		accountURL: d.AccountURL,
		now:        time.Now,
	}, nil
}

// SetClock replaces the clock (tests).
func (s *Service) SetClock(now func() time.Time) { s.now = now }

// SignInConfigured reports whether a provider is set up.
func (s *Service) SignInConfigured() bool { return s.provider != nil }

// AccountURL is the provider's account page ("" when unknown).
func (s *Service) AccountURL() string { return s.accountURL }

// --- ceremonies -------------------------------------------------------------

// Ceremony purposes.
const purposeLogin = "login"

func (s *Service) startCeremony(ctx context.Context, id uuid.UUID, purpose string, p Provider, ch Challenge, data any) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	if _, err := s.q.PruneExpiredCeremonies(ctx); err != nil {
		return fmt.Errorf("prune ceremonies: %w", err)
	}
	ttl := ch.TTL
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	if err := s.q.InsertCeremony(ctx, dbq.InsertCeremonyParams{
		ID: id, Purpose: purpose, Provider: p.ID(), State: ch.State, Context: raw, ExpiresAt: s.now().Add(ttl),
	}); err != nil {
		return fmt.Errorf("store ceremony: %w", err)
	}
	return nil
}

// takeCeremony consumes a ceremony: whatever happens next, it can't be
// finished twice.
func (s *Service) takeCeremony(ctx context.Context, id uuid.UUID, purpose string, data any) (dbq.AuthCeremony, error) {
	row, err := s.q.TakeCeremony(ctx, dbq.TakeCeremonyParams{ID: id, Purpose: purpose})
	if errors.Is(err, pgx.ErrNoRows) {
		return row, ErrCeremonyInvalid
	}
	if err != nil {
		return row, err
	}
	if !row.ExpiresAt.After(s.now()) || s.provider == nil || row.Provider != s.provider.ID() {
		return row, ErrCeremonyInvalid
	}
	if data != nil {
		if err := json.Unmarshal(row.Context, data); err != nil {
			return row, fmt.Errorf("ceremony context: %w", err)
		}
	}
	return row, nil
}

// --- sign-in -------------------------------------------------------------------

// LoginCookie ties a sign-in to the browser that started it. Without it,
// someone could finish their own sign-in in another person's browser by
// sending them the callback link (login CSRF).
const LoginCookie = "__Host-stockpot_login"

type loginContext struct {
	ReturnTo string `json:"returnTo"`
	// Browser is the hash of the LoginCookie value.
	Browser []byte `json:"browser"`
}

// LoginRedirect is a started sign-in: where to send the browser, and the
// LoginCookie it has to bring back to the callback.
type LoginRedirect struct {
	URL     string
	Browser string
	TTL     time.Duration
}

// BeginLogin starts a sign-in and returns where to send the browser.
// returnTo (a same-origin path) is where the callback ends. browser is the
// LoginCookie the browser already has, if any; it's kept, so sign-ins in two
// tabs both work.
func (s *Service) BeginLogin(ctx context.Context, returnTo, browser string) (LoginRedirect, error) {
	if s.provider == nil {
		return LoginRedirect{}, ErrSignInNotConfigured
	}
	if browser == "" {
		browser, _ = randomToken(32)
	}
	id := uuid.Must(uuid.NewV7())
	ch, err := s.provider.BeginLogin(ctx, LoginStart{State: id.String()})
	if err != nil {
		return LoginRedirect{}, err
	}
	if err := s.startCeremony(ctx, id, purposeLogin, s.provider, ch, loginContext{
		ReturnTo: SafeReturnTo(returnTo), Browser: hashToken(browser),
	}); err != nil {
		return LoginRedirect{}, err
	}
	return LoginRedirect{URL: ch.RedirectURL, Browser: browser, TTL: ch.TTL}, nil
}

// SafeReturnTo keeps a same-origin path ("/invite", "/list?x=1") and
// turns anything else (absolute URLs, //host, /\host) into "/".
func SafeReturnTo(p string) string {
	if !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") || strings.HasPrefix(p, "/\\") ||
		len(p) > 512 || strings.ContainsAny(p, "\r\n\\") {
		return "/"
	}
	u, err := url.Parse(p)
	if err != nil || u.Scheme != "" || u.Host != "" {
		return "/"
	}
	return p
}

// FinishLogin redeems the provider's callback and opens a session. It
// returns the path the sign-in asked to return to. browser is the caller's
// LoginCookie; it must be the one the sign-in started with.
//
// The provider decides who may sign in: the identity must be in the users
// or admins group, and the admins group makes a system admin. The name
// comes from the provider on every sign-in. The first sign-in from the
// admins group claims the single admin account from before Pocket ID, so
// its families and history carry over.
func (s *Service) FinishLogin(ctx context.Context, state, code, browser string) (SessionToken, string, error) {
	id, err := uuid.Parse(state)
	if err != nil {
		return SessionToken{}, "/", ErrCeremonyInvalid
	}
	var lc loginContext
	row, err := s.takeCeremony(ctx, id, purposeLogin, &lc)
	if err != nil {
		return SessionToken{}, "/", err
	}
	returnTo := SafeReturnTo(lc.ReturnTo)
	if browser == "" || subtle.ConstantTimeCompare(hashToken(browser), lc.Browser) != 1 {
		return SessionToken{}, returnTo, ErrCeremonyInvalid
	}
	ident, err := s.provider.FinishLogin(ctx, LoginFinish{State: row.State, Code: code})
	if err != nil {
		if errors.Is(err, ErrCredentialInvalid) {
			if aerr := audit.Record(ctx, s.pool, "auth.login.failed", audit.Target{},
				nil, map[string]any{"provider": s.provider.ID(), "reason": err.Error()}); aerr != nil {
				return SessionToken{}, returnTo, aerr
			}
		}
		return SessionToken{}, returnTo, err
	}
	admin := slices.Contains(ident.Groups, s.groups.Admins)
	if !admin && !slices.Contains(ident.Groups, s.groups.Users) {
		if err := audit.Record(ctx, s.pool, "auth.login.denied", audit.Target{}, nil,
			map[string]any{"provider": ident.Provider, "subject": ident.Subject, "reason": "not in a Stockpot group"}); err != nil {
			return SessionToken{}, returnTo, err
		}
		return SessionToken{}, returnTo, ErrNotInGroup
	}
	role := SystemUser
	if admin {
		role = SystemAdmin
	}

	var tok SessionToken
	var disabled uuid.UUID
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.q.WithTx(tx)
		user, linkID, err := s.userFor(ctx, tx, ident, role)
		if err != nil {
			return err
		}
		if user.Status == StatusDisabled {
			disabled = user.ID
			return ErrAccountDisabled
		}
		actx := audit.WithActor(ctx, user.ID, uuid.Nil)
		if user, err = s.syncProfile(actx, tx, user, ident.Name, role); err != nil {
			return err
		}
		hh, _, err := s.defaultHousehold(ctx, q, user.ID)
		if err != nil {
			return err
		}
		if err := q.TouchUserLogin(ctx, user.ID); err != nil {
			return err
		}
		if err := q.TouchIdentityLink(ctx, linkID); err != nil {
			return err
		}
		actx = audit.WithActor(ctx, user.ID, hh)
		if err := audit.Record(actx, tx, "auth.login", audit.UserTarget(user.ID), nil, map[string]any{"provider": ident.Provider}); err != nil {
			return err
		}
		tok, err = s.createSession(actx, q, user, hh, ident.Provider)
		return err
	})
	if errors.Is(err, ErrAccountDisabled) {
		actx := audit.WithActor(ctx, disabled, uuid.Nil)
		if aerr := audit.Record(actx, s.pool, "auth.login.denied", audit.UserTarget(disabled), nil, map[string]any{"reason": "disabled"}); aerr != nil {
			return SessionToken{}, returnTo, aerr
		}
	}
	return tok, returnTo, err
}

// userFor finds the user an identity is linked to, or links one: the
// pre-Pocket ID admin for the first admin sign-in, else a new user.
func (s *Service) userFor(ctx context.Context, tx pgx.Tx, ident Identity, role string) (dbq.AppUser, uuid.UUID, error) {
	q := s.q.WithTx(tx)
	linked := func() (dbq.AppUser, uuid.UUID, bool, error) {
		link, err := q.GetIdentityLink(ctx, dbq.GetIdentityLinkParams{Provider: ident.Provider, Subject: ident.Subject})
		if errors.Is(err, pgx.ErrNoRows) {
			return dbq.AppUser{}, uuid.Nil, false, nil
		}
		if err != nil {
			return dbq.AppUser{}, uuid.Nil, false, err
		}
		user, err := q.GetUserForUpdate(ctx, link.UserID)
		return user, link.ID, true, err
	}
	if user, linkID, ok, err := linked(); ok || err != nil {
		return user, linkID, err
	}
	// Serialize first sign-ins, so two can't claim the same old admin or
	// create the same person twice.
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", adminLockID); err != nil {
		return dbq.AppUser{}, uuid.Nil, err
	}
	if user, linkID, ok, err := linked(); ok || err != nil {
		return user, linkID, err
	}
	var user dbq.AppUser
	claimed := false
	if role == SystemAdmin {
		old, err := q.ListUnlinkedAdmins(ctx, ident.Provider)
		if err != nil {
			return dbq.AppUser{}, uuid.Nil, err
		}
		if len(old) == 1 {
			user, claimed = old[0], true
		}
	}
	if !claimed {
		var err error
		user, err = q.CreateUser(ctx, dbq.CreateUserParams{
			ID: uuid.Must(uuid.NewV7()), DisplayName: ident.Name, Status: StatusActive, SystemRole: role,
		})
		if err != nil {
			return dbq.AppUser{}, uuid.Nil, err
		}
	}
	linkID := uuid.Must(uuid.NewV7())
	if err := q.CreateIdentityLink(ctx, dbq.CreateIdentityLinkParams{
		ID: linkID, UserID: user.ID, Provider: ident.Provider, Subject: ident.Subject, Data: []byte("{}"),
	}); err != nil {
		return dbq.AppUser{}, uuid.Nil, err
	}
	actx := audit.WithActor(ctx, user.ID, uuid.Nil)
	action := "user.create"
	if claimed {
		action = "auth.link.claim_admin"
	}
	if err := audit.Record(actx, tx, action, audit.UserTarget(user.ID), nil,
		map[string]any{"user": userAudit(user), "provider": ident.Provider}); err != nil {
		return dbq.AppUser{}, uuid.Nil, err
	}
	return user, linkID, nil
}

// syncProfile takes the name and admin flag from the provider.
func (s *Service) syncProfile(ctx context.Context, tx pgx.Tx, user dbq.AppUser, name, role string) (dbq.AppUser, error) {
	q := s.q.WithTx(tx)
	var err error
	if name != "" && name != user.DisplayName {
		before := user
		if user, err = q.SetUserDisplayName(ctx, dbq.SetUserDisplayNameParams{ID: user.ID, DisplayName: name}); err != nil {
			return user, err
		}
		if err := audit.Record(ctx, tx, "user.update", audit.UserTarget(user.ID), userAudit(before), userAudit(user)); err != nil {
			return user, err
		}
	}
	if role != user.SystemRole {
		before := user
		if user, err = q.SetUserSystemRole(ctx, dbq.SetUserSystemRoleParams{ID: user.ID, SystemRole: role}); err != nil {
			return user, err
		}
		if err := audit.Record(ctx, tx, "user.role.change", audit.UserTarget(user.ID), userAudit(before), userAudit(user)); err != nil {
			return user, err
		}
	}
	return user, nil
}

// --- helpers --------------------------------------------------------------------

// defaultHousehold is the household a new session starts in: the user's
// first membership that isn't paused.
func (s *Service) defaultHousehold(ctx context.Context, q *dbq.Queries, user uuid.UUID) (uuid.UUID, string, error) {
	ms, err := q.ListMembershipsForUser(ctx, user)
	if err != nil || len(ms) == 0 || ms[0].DisabledAt != nil {
		return uuid.Nil, "", err
	}
	return ms[0].HouseholdID, ms[0].Role, nil
}

func cleanName(field, s string) (string, error) {
	s = strings.Join(strings.Fields(s), " ")
	switch n := utf8.RuneCountInString(s); {
	case n == 0:
		return "", &ValidationError{Field: field, Msg: "is required"}
	case n > 80:
		return "", &ValidationError{Field: field, Msg: "must be at most 80 characters"}
	}
	return s, nil
}

// userAudit is the part of a user an audit diff shows.
func userAudit(u dbq.AppUser) map[string]any {
	return map[string]any{"id": u.ID, "displayName": u.DisplayName, "status": u.Status, "systemRole": u.SystemRole}
}

// clientIP is the request's address for session rows.
func clientIP(ctx context.Context) *netip.Addr {
	info := reqctx.From(ctx)
	if info == nil || info.ClientIP == "" {
		return nil
	}
	ip, err := netip.ParseAddr(info.ClientIP)
	if err != nil {
		return nil
	}
	return &ip
}

func randomToken(n int) (string, []byte) {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	tok := base64.RawURLEncoding.EncodeToString(b)
	h := sha256.Sum256([]byte(tok))
	return tok, h[:]
}

func hashToken(tok string) []byte {
	h := sha256.Sum256([]byte(tok))
	return h[:]
}

// logBackground logs a failed best-effort call (cleanup at the provider).
func logBackground(ctx context.Context, msg string, err error, attrs ...any) {
	slog.WarnContext(ctx, msg, append(attrs, "err", err)...)
}

// SignupConfigured reports whether invites can mint signup links.
func (s *Service) SignupConfigured() bool { return s.signups != nil }
