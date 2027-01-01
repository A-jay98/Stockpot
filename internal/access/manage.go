package access

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"math/big"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/audit"
	"github.com/a-jay98/stockpot/internal/db/dbq"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/jobs"
)

const (
	// keyPrefix lets secret scanners and people recognise a key.
	keyPrefix = "stockpot_key_"
	// maxKeys is how many live keys one person may have.
	maxKeys = 20
	maxName = 60
	// MaxKeyDays is the longest a key may last.
	MaxKeyDays = 365
)

func isKey(bearer string) bool { return strings.HasPrefix(bearer, keyPrefix) }

func hashKey(key string) []byte {
	h := sha256.Sum256([]byte(key))
	return h[:]
}

// newKey returns a key with 256 random bits, in base62 so it can be selected
// and pasted as one word.
func newKey() string {
	const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	out := make([]byte, 43) // 62^43 > 2^256
	n, base, rem := new(big.Int).SetBytes(b), big.NewInt(int64(len(digits))), new(big.Int)
	for i := len(out) - 1; i >= 0; i-- {
		n.DivMod(n, base, rem)
		out[i] = digits[rem.Int64()]
	}
	return keyPrefix + string(out)
}

// Entry is an app or key as its owner or an admin sees it. Never the key.
type Entry struct {
	ID            uuid.UUID
	Kind          string
	UserID        uuid.UUID
	UserName      string
	Name          string
	Scopes        []string
	HouseholdID   *uuid.UUID
	HouseholdName string
	ClientID      *string
	CreatedAt     time.Time
	LastUsedAt    *time.Time
	ExpiresAt     *time.Time
	EndedAt       *time.Time
	EndedBy       *uuid.UUID
}

// EndedByOther reports that someone other than its owner, an admin, ended
// it, so only an admin can allow it again.
func (e Entry) EndedByOther() bool { return e.EndedBy != nil && *e.EndedBy != e.UserID }

// Info is what people need to connect something.
type Info struct {
	Enabled    bool // flag.public_api
	StaticKeys bool // flag.static_keys
	// Resource is the resource URI to ask Pocket ID for a token for.
	Resource string
	// Issuer is the sign-in server, and DevicePage where people type a
	// script's code. Empty when sign-in isn't configured.
	Issuer, DevicePage string
	ScriptClientID     string
	SiriShortcutURL    string
}

// Info returns the addresses and switches.
func (s *Service) Info() Info {
	i := Info{
		Enabled: s.Enabled(), StaticKeys: FlagStaticKeys.Get(s.settings), Resource: s.resource, Issuer: s.issuer,
		ScriptClientID: SettingScriptClientID.Get(s.settings), SiriShortcutURL: SettingSiriShortcutURL.Get(s.settings),
	}
	if s.issuer != "" {
		i.DevicePage = s.issuer + "/device"
	}
	return i
}

// signedIn returns the caller when they are an active person with a session.
// An app or key must never manage access, whatever it is wired to.
func signedIn(ctx context.Context) (*identity.Principal, error) {
	p := identity.PrincipalFrom(ctx)
	switch {
	case p == nil:
		return nil, identity.ErrUnauthenticated
	case !p.Active() || p.SessionID == uuid.Nil:
		return nil, identity.ErrForbidden
	}
	return p, nil
}

func signedInAdmin(ctx context.Context) (*identity.Principal, error) {
	p, err := signedIn(ctx)
	if err == nil && !p.IsAdmin() {
		err = identity.ErrForbidden
	}
	return p, err
}

// List returns the caller's apps, also disconnected ones, and their keys
// that weren't revoked (expired ones too, until they are swept).
func (s *Service) List(ctx context.Context) ([]Entry, error) {
	p, err := signedIn(ctx)
	if err != nil {
		return nil, err
	}
	return s.entries(ctx, `a.user_id = $1 AND (a.kind = 'oauth' OR a.ended_at IS NULL)`, p.UserID)
}

// AdminList is List for everyone.
func (s *Service) AdminList(ctx context.Context) ([]Entry, error) {
	if _, err := signedInAdmin(ctx); err != nil {
		return nil, err
	}
	return s.entries(ctx, `a.kind = 'oauth' OR a.ended_at IS NULL`)
}

func (s *Service) entries(ctx context.Context, where string, args ...any) ([]Entry, error) {
	return entries(ctx, s.pool, where, args...)
}

// entries loads rows with their names; where is a trusted constant.
func entries(ctx context.Context, db dbq.DBTX, where string, args ...any) ([]Entry, error) {
	rows, err := db.Query(ctx, `SELECT a.id, a.kind, a.user_id, u.display_name, a.name, a.scopes, a.household_id,
			coalesce(h.name, ''), a.client_id, a.created_at, a.last_used_at, a.expires_at, a.ended_at, a.ended_by
		FROM api_access a JOIN app_user u ON u.id = a.user_id LEFT JOIN household h ON h.id = a.household_id
		WHERE `+where+` ORDER BY a.created_at DESC, a.id DESC`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Entry, error) {
		var e Entry
		err := r.Scan(&e.ID, &e.Kind, &e.UserID, &e.UserName, &e.Name, &e.Scopes, &e.HouseholdID,
			&e.HouseholdName, &e.ClientID, &e.CreatedAt, &e.LastUsedAt, &e.ExpiresAt, &e.EndedAt, &e.EndedBy)
		return e, err
	})
}

// change locks id (the caller's own, unless admin), lets fn edit it in the
// same transaction, and returns it as it is after.
func (s *Service) change(ctx context.Context, id uuid.UUID, owner *uuid.UUID, fn func(tx pgx.Tx, row accessRow) error) (Entry, error) {
	var out Entry
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		row, err := s.one(ctx, tx, `id = $1 AND ($2::uuid IS NULL OR user_id = $2) FOR UPDATE`, id, owner)
		if errors.Is(err, pgx.ErrNoRows) {
			return identity.ErrNotFound
		}
		if err != nil {
			return err
		}
		if err := fn(tx, row); err != nil {
			return err
		}
		es, err := entries(ctx, tx, `a.id = $1`, id)
		if err != nil {
			return err
		}
		out = es[0]
		return nil
	})
	return out, err
}

// Update renames the caller's app or key, and moves an app to another of
// their households. Nil keeps a value.
func (s *Service) Update(ctx context.Context, id uuid.UUID, name *string, household *uuid.UUID) (Entry, error) {
	p, err := signedIn(ctx)
	if err != nil {
		return Entry{}, err
	}
	return s.change(ctx, id, &p.UserID, func(tx pgx.Tx, row accessRow) error {
		if row.EndedAt != nil && row.Kind == KindKey {
			return ErrKeyEnded
		}
		before := map[string]any{"name": row.Name, "householdId": row.HouseholdID}
		if name != nil {
			n, err := cleanName(*name)
			if err != nil {
				return err
			}
			row.Name = n
		}
		if household != nil {
			if row.Kind == KindKey {
				return &identity.ValidationError{Field: "householdId", Msg: "can't change on a key; make a new one"}
			}
			if err := s.ownHousehold(ctx, tx, p.UserID, *household); err != nil {
				return err
			}
			row.HouseholdID = household
		}
		if _, err := tx.Exec(ctx, `UPDATE api_access SET name = $2, household_id = $3 WHERE id = $1`, id, row.Name, row.HouseholdID); err != nil {
			return err
		}
		action := "api.app.update"
		if row.Kind == KindKey {
			action = "api.key.update"
		}
		return audit.Record(ctx, tx, action, target(id), before, map[string]any{"name": row.Name, "householdId": row.HouseholdID})
	})
}

// ownHousehold checks that user can use household now.
func (s *Service) ownHousehold(ctx context.Context, tx pgx.Tx, user, household uuid.UUID) error {
	m, err := s.q.WithTx(tx).GetMembershipHousehold(ctx, dbq.GetMembershipHouseholdParams{UserID: user, HouseholdID: household})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return identity.ErrNotFound
	case err != nil:
		return err
	case m.DisabledAt != nil:
		return identity.ErrHouseholdDisabled
	}
	return nil
}

// End disconnects the caller's app or revokes their key. The next request
// with it is refused. Ending it again changes nothing.
func (s *Service) End(ctx context.Context, id uuid.UUID) (Entry, error) {
	p, err := signedIn(ctx)
	if err != nil {
		return Entry{}, err
	}
	return s.end(ctx, p, id, &p.UserID)
}

// AdminEnd is End for anyone's. The owner can't undo it.
func (s *Service) AdminEnd(ctx context.Context, id uuid.UUID) (Entry, error) {
	p, err := signedInAdmin(ctx)
	if err != nil {
		return Entry{}, err
	}
	return s.end(ctx, p, id, nil)
}

func (s *Service) end(ctx context.Context, p *identity.Principal, id uuid.UUID, owner *uuid.UUID) (Entry, error) {
	return s.change(ctx, id, owner, func(tx pgx.Tx, row accessRow) error {
		if row.EndedAt != nil {
			// An admin ending what its owner already ended takes over, so the
			// owner can't allow it again. Nothing else changes.
			if *row.EndedBy != row.UserID || p.UserID == row.UserID {
				return nil
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE api_access SET ended_at = coalesce(ended_at, $2), ended_by = $3 WHERE id = $1`, id, s.now(), p.UserID); err != nil {
			return err
		}
		action := "api.app.end"
		if row.Kind == KindKey {
			action = "api.key.revoke"
		}
		return audit.Record(ctx, tx, action, target(id), nil, map[string]any{"name": row.Name, "userId": row.UserID})
	})
}

// Allow lets the caller's disconnected app back in, unless an admin ended it.
func (s *Service) Allow(ctx context.Context, id uuid.UUID) (Entry, error) {
	p, err := signedIn(ctx)
	if err != nil {
		return Entry{}, err
	}
	return s.allow(ctx, id, &p.UserID)
}

// AdminAllow lets anyone's disconnected app back in.
func (s *Service) AdminAllow(ctx context.Context, id uuid.UUID) (Entry, error) {
	if _, err := signedInAdmin(ctx); err != nil {
		return Entry{}, err
	}
	return s.allow(ctx, id, nil)
}

func (s *Service) allow(ctx context.Context, id uuid.UUID, owner *uuid.UUID) (Entry, error) {
	return s.change(ctx, id, owner, func(tx pgx.Tx, row accessRow) error {
		switch {
		case row.Kind == KindKey:
			return ErrKeyEnded
		case row.EndedAt == nil:
			return nil
		case owner != nil && *row.EndedBy != row.UserID:
			return ErrAdminEnded
		}
		if _, err := tx.Exec(ctx, `UPDATE api_access SET ended_at = NULL, ended_by = NULL WHERE id = $1`, id); err != nil {
			return err
		}
		return audit.Record(ctx, tx, "api.app.allow", target(id), nil, map[string]any{"name": row.Name, "userId": row.UserID})
	})
}

// NewKey describes a static key to make.
type NewKey struct {
	Name        string
	Scopes      []string
	HouseholdID uuid.UUID
	Days        int
}

// CreateKey makes a static key for the caller and returns it. This is the
// only time the key itself is ever available.
func (s *Service) CreateKey(ctx context.Context, in NewKey) (Entry, string, error) {
	p, err := signedIn(ctx)
	if err != nil {
		return Entry{}, "", err
	}
	if !s.Enabled() {
		return Entry{}, "", ErrOff
	}
	if !FlagStaticKeys.Get(s.settings) {
		return Entry{}, "", ErrStaticKeysOff
	}
	name, err := cleanName(in.Name)
	if err != nil {
		return Entry{}, "", err
	}
	scopes := known(in.Scopes)
	if len(scopes) == 0 || slices.ContainsFunc(in.Scopes, func(x string) bool { return !slices.Contains(Scopes, x) }) {
		return Entry{}, "", &identity.ValidationError{Field: "scopes", Msg: "pick at least one of " + strings.Join(Scopes, ", ")}
	}
	if in.Days < 1 || in.Days > MaxKeyDays {
		return Entry{}, "", &identity.ValidationError{Field: "expiresInDays", Msg: "must be between 1 and 365"}
	}
	key, id, now := newKey(), uuid.Must(uuid.NewV7()), s.now()
	expires := now.Add(time.Duration(in.Days) * 24 * time.Hour)
	var out Entry
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Lock the person, so requests at once can't pass the cap.
		if _, err := s.q.WithTx(tx).GetUserForUpdate(ctx, p.UserID); err != nil {
			return err
		}
		if err := s.ownHousehold(ctx, tx, p.UserID, in.HouseholdID); err != nil {
			return err
		}
		var live int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM api_access WHERE kind = 'key' AND user_id = $1
			AND ended_at IS NULL AND expires_at > $2`, p.UserID, now).Scan(&live); err != nil {
			return err
		}
		if live >= maxKeys {
			return ErrTooManyKeys
		}
		if _, err := tx.Exec(ctx, `INSERT INTO api_access (id, kind, user_id, household_id, name, scopes, token_hash, expires_at, created_at)
			VALUES ($1, 'key', $2, $3, $4, $5, $6, $7, $8)`, id, p.UserID, in.HouseholdID, name, scopes, hashKey(key), expires, now); err != nil {
			return err
		}
		if err := audit.Record(ctx, tx, "api.key.create", target(id), nil, map[string]any{
			"name": name, "scopes": scopes, "householdId": in.HouseholdID, "expiresAt": expires,
		}); err != nil {
			return err
		}
		es, err := entries(ctx, tx, `a.id = $1`, id)
		if err == nil {
			out = es[0]
		}
		return err
	})
	if err != nil {
		return Entry{}, "", err
	}
	return out, key, nil
}

func cleanName(s string) (string, error) {
	s = strings.Join(strings.Fields(s), " ")
	if n := utf8.RuneCountInString(s); n == 0 || n > maxName || strings.ContainsFunc(s, unicode.IsControl) {
		return "", &identity.ValidationError{Field: "name", Msg: "must be 1 to 60 ordinary characters"}
	}
	return s, nil
}

// Sweepers delete keys that expired or were revoked more than
// retention.expired_auth_days ago. Disconnected apps stay: their row is what
// keeps them out.
func Sweepers(pool *pgxpool.Pool) []jobs.Sweeper {
	const batch = 1000
	return []jobs.Sweeper{{
		Name: "api_key",
		Days: identity.RetentionExpiredAuthDays,
		Sweep: func(ctx context.Context, before time.Time) (int64, error) {
			return jobs.SweepInBatches(ctx, batch, func(ctx context.Context) (int64, error) {
				tag, err := pool.Exec(ctx, `DELETE FROM api_access WHERE id IN (
					SELECT id FROM api_access WHERE kind = 'key' AND least(ended_at, expires_at) < $1 LIMIT $2)`, before, batch)
				return tag.RowsAffected(), err
			})
		},
	}}
}
