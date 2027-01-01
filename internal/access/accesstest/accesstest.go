// Package accesstest helps test what connected apps and static keys can do:
// a fake Pocket ID that issues access tokens, people to issue them for, and
// keys.
package accesstest

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/identity/pocketid"
	"github.com/a-jay98/stockpot/internal/identity/pocketid/pocketidtest"
	"github.com/a-jay98/stockpot/internal/settings"
)

// Resource is the made-up resource URI tokens are for.
const Resource = "https://stockpot.example.com/api/public"

// Issuer is a fake Pocket ID that also signs access tokens, in the shape
// Pocket ID documents: RFC 9068 (typ at+jwt), aud a list, scope a string and
// scp the same as a list.
type Issuer struct {
	*pocketidtest.Server
	// Audience is the resource URI its tokens are for.
	Audience string
}

// NewIssuer starts a fake Pocket ID, stopped when the test ends.
func NewIssuer(t testing.TB) *Issuer {
	t.Helper()
	return &Issuer{Server: pocketidtest.New(t), Audience: Resource}
}

// Token signs an access token for the person with subject, as if they had
// connected clientID. edit may change the claims ("typ" and "kid" change the
// header; a nil value removes a claim).
func (i *Issuer) Token(subject, clientID string, scopes []string, edit ...map[string]any) string {
	now := time.Now()
	claims := map[string]any{
		"typ": "at+jwt", "kid": "k1",
		"iss": i.Issuer, "sub": subject, "aud": []string{i.Audience}, "client_id": clientID,
		"scope": strings.Join(scopes, " "), "scp": scopes, "jti": uuid.NewString(),
		"iat": now.Unix(), "exp": now.Add(time.Hour).Unix(),
	}
	for _, e := range edit {
		for k, v := range e {
			if claims[k] = v; v == nil {
				delete(claims, k)
			}
		}
	}
	typ, _ := claims["typ"].(string)
	kid, _ := claims["kid"].(string)
	delete(claims, "typ")
	delete(claims, "kid")
	return i.Sign(typ, kid, claims)
}

// NewService returns an access service that trusts i, with the public API
// switched on.
func NewService(t testing.TB, pool *pgxpool.Pool, i *Issuer) (*access.Service, *settings.Store) {
	t.Helper()
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	if err := settings.SetValue(t.Context(), store, access.FlagPublicAPI, true, nil); err != nil {
		t.Fatal(err)
	}
	svc, err := access.NewService(access.Deps{
		Pool: pool, Settings: store,
		Verifier: &access.Verifier{Issuer: i.Issuer, Audience: i.Audience, Provider: pocketid.ProviderID},
	})
	if err != nil {
		t.Fatal(err)
	}
	return svc, store
}

// Person is someone with a household who has signed in once.
type Person struct {
	ID        uuid.UUID
	Subject   string
	Household uuid.UUID
}

// NewPerson adds a person who owns the household "Home".
func NewPerson(t testing.TB, pool *pgxpool.Pool, name string) Person {
	t.Helper()
	p := Person{ID: uuid.New(), Subject: uuid.NewString()}
	Exec(t, pool, `INSERT INTO app_user (id, display_name, status, system_role) VALUES ($1, $2, 'active', 'user')`, p.ID, name)
	Exec(t, pool, `INSERT INTO identity_link (id, user_id, provider, subject) VALUES ($1, $2, $3, $4)`,
		uuid.New(), p.ID, pocketid.ProviderID, p.Subject)
	p.Household = NewHousehold(t, pool, p.ID, "Home")
	return p
}

// NewHousehold adds a household owned by user.
func NewHousehold(t testing.TB, pool *pgxpool.Pool, user uuid.UUID, name string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	Exec(t, pool, `INSERT INTO household (id, name, created_by) VALUES ($1, $2, $3)`, id, name, user)
	Exec(t, pool, `INSERT INTO membership (user_id, household_id, role) VALUES ($1, $2, 'owner')`, user, id)
	return id
}

// Key gives p a static key with scopes that lasts 90 days.
func Key(t testing.TB, pool *pgxpool.Pool, p Person, scopes ...string) (key string, id uuid.UUID) {
	t.Helper()
	key, id = "stockpot_key_"+rand.Text(), uuid.New()
	hash := sha256.Sum256([]byte(key))
	Exec(t, pool, `INSERT INTO api_access (id, kind, user_id, household_id, name, scopes, token_hash, expires_at)
		VALUES ($1, 'key', $2, $3, 'Test key', $4, $5, now() + interval '90 days')`, id, p.ID, p.Household, scopes, hash[:])
	return key, id
}

// Exec runs sql or fails the test.
func Exec(t testing.TB, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}
