// Package access lets apps and scripts act for a person: with a Pocket ID
// access token (an app the person connected) or with a static key. It
// verifies the credential, keeps one api_access row per app or key, limits
// how often each may call, and lets people and admins manage them.
//
// It knows nothing about HTTP routes or what the scopes guard, and takes the
// expected audience as a parameter, so more than one resource (the public
// API, later the MCP server) can use it. See docs/architecture-public-api.md.
package access

import (
	"context"
	"errors"
	"log/slog"
	"net/url"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/db/dbq"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/reqctx"
	"github.com/a-jay98/stockpot/internal/settings"
)

// Scopes an app or key can have. They are also the permission keys of the
// API registered in Pocket ID.
const (
	ScopeListRead     = "list:read"
	ScopeListAdd      = "list:add"
	ScopeListWrite    = "list:write"
	ScopeKitchenRead  = "kitchen:read"
	ScopeKitchenWrite = "kitchen:write"
)

// Scopes lists every scope, in the order screens show them.
var Scopes = []string{ScopeListRead, ScopeListAdd, ScopeListWrite, ScopeKitchenRead, ScopeKitchenWrite}

// Kinds of access.
const (
	KindOAuth = "oauth" // an app connected with Pocket ID
	KindKey   = "key"   // a static key
)

// Error is a refusal the caller may see. Code is stable; the HTTP layer maps
// it to a status. Say is the same as one spoken sentence, for voice clients.
type Error struct {
	Code string
	Msg  string
	Say  string
	// RetryAfter is set on rate_limited.
	RetryAfter time.Duration
}

func (e *Error) Error() string { return e.Code + ": " + e.Msg }

// Is matches by code, so a rate_limited with a RetryAfter is ErrRateLimited.
func (e *Error) Is(target error) bool {
	t, ok := target.(*Error) //nolint:errorlint // Is compares one level by contract
	return ok && t.Code == e.Code
}

// Refusals.
var (
	ErrOff                  = &Error{Code: "api_off", Msg: "The Stockpot API is turned off.", Say: "Stockpot’s API is turned off right now."}
	ErrInvalidToken         = &Error{Code: "invalid_token", Msg: "This token or key is missing, wrong, expired or revoked.", Say: "Stockpot didn’t accept the sign-in. Connect again in Stockpot."}
	ErrInvalidKey           = &Error{Code: "invalid_token", Msg: "This key is wrong, expired or revoked.", Say: "Your Stockpot key no longer works. Make a new one in Stockpot."}
	ErrStaticKeysOff        = &Error{Code: "static_keys_off", Msg: "Static keys are turned off. Connect with J ID instead.", Say: "Stockpot keys are turned off. Ask your Stockpot admin."}
	ErrSignInUnavailable    = &Error{Code: "sign_in_unavailable", Msg: "J ID can’t be reached to check this token. Try again in a minute.", Say: "Stockpot can’t check your sign-in right now. Try again in a minute."}
	ErrPersonRequired       = &Error{Code: "person_required", Msg: "This token belongs to an app, not to a person. Sign in as a person.", Say: "Stockpot needs a person to sign in."}
	ErrNoAccount            = &Error{Code: "no_account", Msg: "Sign in to Stockpot once first.", Say: "Sign in to Stockpot once first."}
	ErrAccountDisabled      = &Error{Code: "account_disabled", Msg: "This account is disabled.", Say: "Your Stockpot account is disabled."}
	ErrDisconnected         = &Error{Code: "app_disconnected", Msg: "This app was disconnected. Allow it again in Stockpot, under Connected apps.", Say: "This app was disconnected from Stockpot."}
	ErrHouseholdUnavailable = &Error{Code: "household_unavailable", Msg: "The household this was connected to isn’t available. Pick another in Stockpot, under Connected apps.", Say: "Stockpot can’t open that household right now."}
	ErrInsufficientScope    = &Error{Code: "insufficient_scope", Msg: "This app or key isn’t allowed to do that.", Say: "This isn’t allowed to do that in Stockpot."}
	ErrRateLimited          = &Error{Code: "rate_limited", Msg: "Too many requests. Wait a moment.", Say: "That was too many requests. Try again in a minute."}

	// Management.
	ErrAdminEnded  = &Error{Code: "ended_by_admin", Msg: "An admin disconnected this app. Ask them to allow it again."}
	ErrKeyEnded    = &Error{Code: "key_revoked", Msg: "A revoked key can’t be used again. Make a new one."}
	ErrTooManyKeys = &Error{Code: "too_many_keys", Msg: "You have 20 keys already. Revoke one first."}
)

// Grant is a verified credential: who it acts for, where, and what it may do.
type Grant struct {
	ID   uuid.UUID // api_access.id
	Kind string
	Name string
	// Scopes are the token's own (or the key's), never the wider set the row
	// remembers for display.
	Scopes []string
	// ExpiresAt is when a key stops working; nil for apps.
	ExpiresAt *time.Time
	// Principal is the person, as an ordinary user without a session, so
	// nothing meant for admins or sessions accepts it.
	Principal *identity.Principal
}

// Allows reports whether the grant has any of scopes. None means any valid
// credential will do.
func (g *Grant) Allows(scopes []string) bool {
	return len(scopes) == 0 || slices.ContainsFunc(scopes, func(s string) bool { return slices.Contains(g.Scopes, s) })
}

type grantKey struct{}

// WithGrant returns ctx acting as g: identity.PrincipalFrom and GrantFrom
// answer from it.
func WithGrant(ctx context.Context, g *Grant) context.Context {
	return identity.WithPrincipal(context.WithValue(ctx, grantKey{}, g), g.Principal)
}

// GrantFrom returns the request's grant, or nil.
func GrantFrom(ctx context.Context) *Grant {
	g, _ := ctx.Value(grantKey{}).(*Grant)
	return g
}

// Service verifies credentials and manages apps and keys.
type Service struct {
	pool     *pgxpool.Pool
	q        *dbq.Queries
	settings *settings.Store
	verifier *Verifier
	resource string
	issuer   string
	calls    *limiter // per api_access row
	failures *limiter // refused credentials, per client address
	now      func() time.Time
}

// Deps configure a Service.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	// Verifier checks Pocket ID tokens for this resource.
	Verifier *Verifier
}

// Resource is the public API's resource URI for an app at origin: the
// audience of its tokens, registered in Pocket ID.
func Resource(origin *url.URL) string {
	return (&url.URL{Scheme: origin.Scheme, Host: origin.Host, Path: "/api/public"}).String()
}

// NewService returns the access service.
func NewService(d Deps) (*Service, error) {
	if d.Pool == nil || d.Settings == nil || d.Verifier == nil || d.Verifier.Audience == "" {
		return nil, errors.New("access: Pool, Settings and a Verifier with an Audience are required")
	}
	s := &Service{
		pool: d.Pool, q: dbq.New(d.Pool), settings: d.Settings, verifier: d.Verifier,
		resource: d.Verifier.Audience, issuer: d.Verifier.Issuer, now: time.Now,
	}
	clock := func() time.Time { return s.now() }
	s.calls, s.failures = newLimiter(clock), newLimiter(clock)
	return s, nil
}

// SetClock replaces the clock (tests).
func (s *Service) SetClock(now func() time.Time) { s.now, s.verifier.now = now, now }

// Enabled reports flag.public_api.
func (s *Service) Enabled() bool { return FlagPublicAPI.Get(s.settings) }

// maxFailures is how many refused credentials one address may send a minute
// before the answer becomes rate_limited. Good credentials from that address
// still work: a home shares one, and a forgotten script with an old key must
// not stop the others.
const maxFailures = 30

// Authenticate verifies a bearer credential (without the "Bearer " prefix)
// and returns what it grants. Refusals are *Error; anything else is a
// failure on this side. Once the person is known it marks the request as
// theirs (reqctx), also when it is refused after that.
func (s *Service) Authenticate(ctx context.Context, bearer string) (*Grant, error) {
	if !s.Enabled() {
		return nil, ErrOff
	}
	if bearer == "" {
		return nil, ErrInvalidToken
	}
	g, err := s.authenticate(ctx, bearer)
	if slices.ContainsFunc(anonymous, func(e error) bool { return errors.Is(err, e) }) {
		if wait, ok := s.failures.take(addressOf(ctx), maxFailures); !ok {
			return nil, rateLimited(wait)
		}
	}
	return g, err
}

// anonymous are the refusals that come before there is an app or key to
// count the request against.
var anonymous = []error{ErrInvalidToken, ErrPersonRequired, ErrNoAccount, ErrAccountDisabled}

func rateLimited(wait time.Duration) *Error {
	e := *ErrRateLimited
	e.RetryAfter = wait
	return &e
}

func (s *Service) authenticate(ctx context.Context, bearer string) (*Grant, error) {
	var (
		row    accessRow
		user   dbq.AppUser
		scopes []string
		err    error
	)
	if isKey(bearer) {
		row, user, err = s.byKey(ctx, bearer)
		scopes = row.Scopes
	} else {
		row, user, scopes, err = s.byToken(ctx, bearer)
	}
	if err != nil {
		return nil, err
	}
	s.mark(ctx, row, user)

	perMinute := SettingRequestsPerMinute.Get(s.settings)
	if wait, ok := s.calls.take(row.ID.String(), perMinute); !ok {
		return nil, rateLimited(wait)
	}
	if user.Status != identity.StatusActive {
		return nil, ErrAccountDisabled
	}
	if row.EndedAt != nil {
		return nil, ErrDisconnected
	}
	if row.HouseholdID == nil {
		return nil, ErrHouseholdUnavailable
	}
	m, err := s.q.GetMembershipHousehold(ctx, dbq.GetMembershipHouseholdParams{UserID: user.ID, HouseholdID: *row.HouseholdID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && m.DisabledAt != nil) {
		return nil, ErrHouseholdUnavailable
	}
	if err != nil {
		return nil, err
	}
	if err := s.touch(ctx, row, scopes); err != nil {
		return nil, err
	}
	return &Grant{
		ID: row.ID, Kind: row.Kind, Name: row.Name, Scopes: scopes, ExpiresAt: row.ExpiresAt,
		Principal: &identity.Principal{
			UserID: user.ID, DisplayName: user.DisplayName, Status: user.Status,
			SystemRole:  identity.SystemUser, // also for an admin
			HouseholdID: *row.HouseholdID, HouseholdRole: m.Role,
		},
	}, nil
}

// byKey finds the key's row and owner.
func (s *Service) byKey(ctx context.Context, key string) (accessRow, dbq.AppUser, error) {
	row, err := s.one(ctx, s.pool, `token_hash = $1`, hashKey(key))
	if errors.Is(err, pgx.ErrNoRows) {
		return row, dbq.AppUser{}, ErrInvalidKey
	}
	if err != nil {
		return row, dbq.AppUser{}, err
	}
	if row.EndedAt != nil || row.ExpiresAt == nil || !row.ExpiresAt.After(s.now()) {
		return row, dbq.AppUser{}, ErrInvalidKey
	}
	if !FlagStaticKeys.Get(s.settings) {
		return row, dbq.AppUser{}, ErrStaticKeysOff
	}
	user, err := s.q.GetUser(ctx, row.UserID)
	return row, user, err
}

// byToken verifies a Pocket ID access token and finds the person and their
// connection to the app, making it on first use.
func (s *Service) byToken(ctx context.Context, raw string) (accessRow, dbq.AppUser, []string, error) {
	tok, err := s.verifier.Verify(ctx, raw)
	if err != nil {
		level := slog.LevelInfo
		if errors.Is(err, ErrSignInUnavailable) {
			level = slog.LevelWarn
		}
		slog.Log(ctx, level, "access token refused", "err", err) // the reason, never the token
		return accessRow{}, dbq.AppUser{}, nil, err
	}
	if tok.AppItself() {
		return accessRow{}, dbq.AppUser{}, nil, ErrPersonRequired
	}
	link, err := s.q.GetIdentityLink(ctx, dbq.GetIdentityLinkParams{Provider: s.verifier.Provider, Subject: tok.Subject})
	if errors.Is(err, pgx.ErrNoRows) {
		return accessRow{}, dbq.AppUser{}, nil, ErrNoAccount
	}
	if err != nil {
		return accessRow{}, dbq.AppUser{}, nil, err
	}
	user, err := s.q.GetUser(ctx, link.UserID)
	if err != nil {
		return accessRow{}, dbq.AppUser{}, nil, err
	}
	if user.Status != identity.StatusActive {
		s.mark(ctx, accessRow{}, user)
		return accessRow{}, user, nil, ErrAccountDisabled
	}
	scopes := known(tok.Scopes)
	row, err := s.one(ctx, s.pool, `kind = 'oauth' AND user_id = $1 AND client_id = $2`, user.ID, tok.ClientID)
	if errors.Is(err, pgx.ErrNoRows) {
		row, err = s.connect(ctx, user.ID, tok.ClientID, scopes)
	}
	return row, user, scopes, err
}

// connect makes the row for an app's first use, in the household sign-in
// would pick. Two first requests at once end up with the same row.
func (s *Service) connect(ctx context.Context, user uuid.UUID, clientID string, scopes []string) (accessRow, error) {
	var row accessRow
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		hh, _, err := identity.DefaultHousehold(ctx, s.q.WithTx(tx), user)
		if err != nil {
			return err
		}
		if hh == uuid.Nil {
			// Nothing to connect to yet. No row, so the first use after they
			// join a household starts clean.
			return ErrHouseholdUnavailable
		}
		name, err := s.defaultName(ctx, tx, user, clientID)
		if err != nil {
			return err
		}
		id := uuid.Must(uuid.NewV7())
		tag, err := tx.Exec(ctx, `INSERT INTO api_access (id, kind, user_id, household_id, name, scopes, client_id)
			VALUES ($1, 'oauth', $2, $3, $4, $5, $6)
			ON CONFLICT (user_id, client_id) WHERE kind = 'oauth' DO NOTHING`, id, user, hh, name, scopes, clientID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 1 {
			actx := audit.WithActor(ctx, user, hh)
			if err := audit.Record(actx, tx, "api.app.connect", target(id), nil, map[string]any{
				"name": name, "clientId": clientID, "scopes": scopes, "householdId": hh,
			}); err != nil {
				return err
			}
		}
		row, err = s.one(ctx, tx, `kind = 'oauth' AND user_id = $1 AND client_id = $2`, user, clientID)
		return err
	})
	return row, err
}

// defaultName names a new connection. A token carries only the client id,
// and Pocket ID has no public endpoint for client names. A name someone else
// gave the app is only borrowed within a household: names can be private.
func (s *Service) defaultName(ctx context.Context, tx pgx.Tx, user uuid.UUID, clientID string) (string, error) {
	if clientID == SettingScriptClientID.Get(s.settings) {
		return "Stockpot scripts", nil
	}
	// Assistants identify themselves with the address of a metadata document.
	if u, err := url.Parse(clientID); err == nil && u.Scheme == "https" && u.Hostname() != "" {
		return truncate(u.Hostname(), maxName), nil
	}
	var name string
	err := tx.QueryRow(ctx, `SELECT a.name FROM api_access a WHERE a.kind = 'oauth' AND a.client_id = $1
		AND EXISTS (SELECT 1 FROM membership mine JOIN membership theirs USING (household_id)
			WHERE mine.user_id = $2 AND theirs.user_id = a.user_id)
		ORDER BY a.created_at DESC, a.id LIMIT 1`, clientID, user).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "New app", nil
	}
	return name, err
}

// touchEvery throttles last_used_at writes.
const touchEvery = time.Minute

// touch notes the use, and scopes an app hadn't shown before.
func (s *Service) touch(ctx context.Context, row accessRow, scopes []string) error {
	now := s.now()
	seen := row.Scopes
	if row.Kind == KindOAuth {
		seen = known(append(slices.Clone(row.Scopes), scopes...))
	}
	if row.LastUsedAt != nil && now.Sub(*row.LastUsedAt) < touchEvery && len(seen) == len(row.Scopes) {
		return nil
	}
	_, err := s.pool.Exec(ctx, `UPDATE api_access SET last_used_at = $2, scopes = $3 WHERE id = $1`, row.ID, now, seen)
	return err
}

// mark records who is calling, for the access log and audit events.
func (*Service) mark(ctx context.Context, row accessRow, user dbq.AppUser) {
	info := reqctx.From(ctx)
	if info == nil {
		return
	}
	info.UserID, info.AccessID, info.AccessName = user.ID, row.ID, row.Name
	if row.HouseholdID != nil {
		info.HouseholdID = *row.HouseholdID
	}
}

// known keeps the scopes this server has, once each, in Scopes order.
func known(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range Scopes {
		if slices.Contains(in, s) {
			out = append(out, s)
		}
	}
	return out
}

func target(id uuid.UUID) audit.Target { return audit.Target{Type: "api_access", ID: id.String()} }

func truncate(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// accessRow is an api_access row without its key hash.
type accessRow struct {
	ID          uuid.UUID
	Kind        string
	UserID      uuid.UUID
	HouseholdID *uuid.UUID
	Name        string
	Scopes      []string
	ClientID    *string
	ExpiresAt   *time.Time
	CreatedAt   time.Time
	LastUsedAt  *time.Time
	EndedAt     *time.Time
	EndedBy     *uuid.UUID
}

const rowColumns = `id, kind, user_id, household_id, name, scopes, client_id, expires_at, created_at, last_used_at, ended_at, ended_by`

// one loads a row; where is a trusted constant.
func (*Service) one(ctx context.Context, db dbq.DBTX, where string, args ...any) (accessRow, error) {
	var r accessRow
	err := db.QueryRow(ctx, `SELECT `+rowColumns+` FROM api_access WHERE `+where, args...).Scan(
		&r.ID, &r.Kind, &r.UserID, &r.HouseholdID, &r.Name, &r.Scopes, &r.ClientID, &r.ExpiresAt, &r.CreatedAt, &r.LastUsedAt, &r.EndedAt, &r.EndedBy)
	return r, err
}
