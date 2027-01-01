package access_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/access/accesstest"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/identity/pocketid/pocketidtest"
	"github.com/a-jay98/stockpot/internal/reqctx"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

type env struct {
	t     *testing.T
	pool  *pgxpool.Pool
	idp   *accesstest.Issuer
	svc   *access.Service
	store *settings.Store
	sam   accesstest.Person
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{t: t, pool: testdb.New(t), idp: accesstest.NewIssuer(t)}
	e.svc, e.store = accesstest.NewService(t, e.pool, e.idp)
	e.sam = accesstest.NewPerson(t, e.pool, "Sam")
	return e
}

func (e *env) exec(sql string, args ...any) { e.t.Helper(); accesstest.Exec(e.t, e.pool, sql, args...) }

func (e *env) count(sql string, args ...any) int {
	e.t.Helper()
	var n int
	if err := e.pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

// auth authenticates as a request from ip.
func (e *env) auth(ip, bearer string) (*access.Grant, *reqctx.Info, error) {
	info := &reqctx.Info{RequestID: "r", ClientIP: ip}
	g, err := e.svc.Authenticate(reqctx.With(e.t.Context(), info), bearer)
	return g, info, err
}

func (e *env) ok(bearer string) *access.Grant {
	e.t.Helper()
	g, _, err := e.auth("192.0.2.1", bearer)
	if err != nil {
		e.t.Fatal(err)
	}
	return g
}

func (e *env) refused(name, bearer string, want error) {
	e.t.Helper()
	if _, _, err := e.auth("192.0.2.1", bearer); !errors.Is(err, want) {
		e.t.Errorf("%s: err = %v, want %v", name, err, want)
	}
}

// session is p signed in to the app.
func session(t *testing.T, p accesstest.Person, role string) context.Context {
	return identity.WithPrincipal(t.Context(), &identity.Principal{
		UserID: p.ID, SessionID: uuid.New(), Status: identity.StatusActive, SystemRole: role, HouseholdID: p.Household,
	})
}

var listRead = []string{access.ScopeListRead}

func TestTokenConnectsOnFirstUse(t *testing.T) {
	e := newEnv(t)
	e.exec(`UPDATE app_user SET system_role = 'admin' WHERE id = $1`, e.sam.ID)
	tok := e.idp.Token(e.sam.Subject, "client-a", []string{"openid", access.ScopeKitchenRead, access.ScopeListRead, "other:thing"})
	g, info, err := e.auth("192.0.2.1", tok)
	if err != nil {
		t.Fatal(err)
	}
	if g.Kind != access.KindOAuth || g.Name != "New app" || !slices.Equal(g.Scopes, []string{access.ScopeListRead, access.ScopeKitchenRead}) {
		t.Errorf("grant = %+v", g)
	}
	p := g.Principal
	if p.UserID != e.sam.ID || p.HouseholdID != e.sam.Household || p.SessionID != uuid.Nil || p.SystemRole != identity.SystemUser || p.IsAdmin() {
		t.Errorf("principal = %+v; an admin's token must be an ordinary user's", p)
	}
	if info.AccessID != g.ID || info.AccessName != "New app" || info.UserID != e.sam.ID || info.HouseholdID != e.sam.Household {
		t.Errorf("request marked as %+v", info)
	}
	// A second use, with openid (aud then holds the issuer too) or a plain string aud.
	for _, aud := range []any{[]string{e.idp.Issuer, e.idp.Audience}, e.idp.Audience} {
		if g2 := e.ok(e.idp.Token(e.sam.Subject, "client-a", []string{access.ScopeListAdd}, map[string]any{"aud": aud})); g2.ID != g.ID || !slices.Equal(g2.Scopes, []string{access.ScopeListAdd}) {
			t.Errorf("second use = %+v; scopes must be the token's own", g2)
		}
	}
	if n := e.count(`SELECT count(*) FROM api_access WHERE scopes = '{list:read,list:add,kitchen:read}' AND last_used_at IS NOT NULL`); n != 1 {
		t.Errorf("%d rows remember every scope seen", n)
	}
	if n := e.count(`SELECT count(*) FROM audit_event WHERE action = 'api.app.connect' AND actor_id = $1`, e.sam.ID); n != 1 {
		t.Errorf("%d connect events", n)
	}
}

func TestTwoFirstRequestsAtOnce(t *testing.T) {
	e := newEnv(t)
	tok := e.idp.Token(e.sam.Subject, "client-a", listRead)
	ids := make([]uuid.UUID, 6)
	var wg sync.WaitGroup
	for i := range ids {
		wg.Go(func() {
			g, _, err := e.auth("192.0.2.1", tok)
			if err != nil {
				t.Error(err)
				return
			}
			ids[i] = g.ID
		})
	}
	wg.Wait()
	if len(slices.Compact(ids)) != 1 || e.count(`SELECT count(*) FROM audit_event WHERE action = 'api.app.connect'`) != 1 {
		t.Errorf("ids = %v", ids)
	}
}

func TestBadTokens(t *testing.T) {
	e := newEnv(t)
	good := e.idp.Token(e.sam.Subject, "client-a", listRead)
	head, rest, _ := strings.Cut(good, ".")
	payload, sig, _ := strings.Cut(rest, ".")
	admin := accesstest.NewPerson(t, e.pool, "Kim")
	_, kims, _ := strings.Cut(e.idp.Token(admin.Subject, "client-a", listRead), ".")
	kimsPayload, _, _ := strings.Cut(kims, ".")
	edit := func(c map[string]any) string { return e.idp.Token(e.sam.Subject, "client-a", listRead, c) }
	other := accesstest.NewIssuer(t)
	for name, tok := range map[string]string{
		"nothing":            "",
		"garbage":            "abc",
		"garbage JWT":        "a.b.c",
		"wrong typ":          edit(map[string]any{"typ": "JWT"}),
		"ID token":           e.idp.IDToken(pocketidtest.User{Subject: e.sam.Subject}, "n"),
		"wrong iss":          edit(map[string]any{"iss": "https://other.example.com"}),
		"wrong aud":          edit(map[string]any{"aud": []string{"https://stockpot.example.com/api/mcp"}}),
		"aud with slash":     edit(map[string]any{"aud": []string{e.idp.Audience + "/"}}),
		"no aud":             edit(map[string]any{"aud": nil}),
		"expired":            edit(map[string]any{"exp": time.Now().Add(-time.Second).Unix()}),
		"no exp":             edit(map[string]any{"exp": nil}),
		"no sub":             edit(map[string]any{"sub": nil}),
		"no client_id":       edit(map[string]any{"client_id": nil}),
		"unknown kid":        edit(map[string]any{"kid": "k2"}),
		"swapped payload":    head + "." + kimsPayload + "." + sig,
		"no signature":       head + "." + payload + ".",
		"alg none":           "eyJhbGciOiJub25lIiwidHlwIjoiYXQrand0In0." + payload + ".",
		"signed by another":  other.Token(e.sam.Subject, "client-a", listRead, map[string]any{"iss": e.idp.Issuer}),
		"too long":           edit(map[string]any{"x": strings.Repeat("x", 9000)}),
		"key that isn't one": "stockpot_key_nope",
	} {
		e.refused(name, tok, access.ErrInvalidToken)
	}
	if n := e.count(`SELECT count(*) FROM api_access`); n != 0 {
		t.Errorf("%d connections made", n)
	}
	e.ok(good)
}

func TestRefusedPeople(t *testing.T) {
	e := newEnv(t)
	tok := e.idp.Token(e.sam.Subject, "client-a", listRead)
	e.refused("app as itself", e.idp.Token("client-abc", "abc", listRead), access.ErrPersonRequired)
	e.refused("unknown person", e.idp.Token("nobody", "client-a", listRead), access.ErrNoAccount)

	e.exec(`UPDATE household SET disabled_at = now() WHERE id = $1`, e.sam.Household)
	e.refused("no household to connect to", tok, access.ErrHouseholdUnavailable)
	if n := e.count(`SELECT count(*) FROM api_access`); n != 0 {
		t.Errorf("%d connections made without a household", n)
	}
	e.exec(`UPDATE household SET disabled_at = NULL`)
	id := e.ok(tok).ID
	key, _ := accesstest.Key(t, e.pool, e.sam, listRead...)
	e.ok(key)

	// Each is undone before the next. Another household must never step in.
	accesstest.NewHousehold(t, e.pool, e.sam.ID, "Cabin")
	for _, c := range []struct {
		name, do, undo string
		arg            uuid.UUID
		want           error
	}{
		{"disabled", `UPDATE app_user SET status = 'disabled' WHERE id = $1`, `UPDATE app_user SET status = 'active' WHERE id = $1`, e.sam.ID, access.ErrAccountDisabled},
		{"paused household", `UPDATE household SET disabled_at = now() WHERE id = $1`, `UPDATE household SET disabled_at = NULL WHERE id = $1`, e.sam.Household, access.ErrHouseholdUnavailable},
		{"left household", `UPDATE membership SET household_id = household_id, user_id = (SELECT id FROM app_user WHERE display_name = 'Kim') WHERE household_id = $1`, `UPDATE membership SET user_id = (SELECT id FROM app_user WHERE display_name = 'Sam') WHERE household_id = $1`, e.sam.Household, access.ErrHouseholdUnavailable},
	} {
		if c.name == "left household" {
			accesstest.NewPerson(t, e.pool, "Kim")
		}
		e.exec(c.do, c.arg)
		e.refused(c.name+", token", tok, c.want)
		e.refused(c.name+", key", key, c.want)
		e.exec(c.undo, c.arg)
		e.ok(tok)
		e.ok(key)
	}
	e.exec(`UPDATE api_access SET household_id = NULL`)
	e.refused("household gone", tok, access.ErrHouseholdUnavailable)
	e.exec(`UPDATE api_access SET household_id = $2, ended_at = now(), ended_by = user_id WHERE id = $1`, id, e.sam.Household)
	e.refused("disconnected", tok, access.ErrDisconnected)
	e.refused("disconnected, new sign-in", e.idp.Token(e.sam.Subject, "client-a", listRead), access.ErrDisconnected)
}

func TestKeyStates(t *testing.T) {
	e := newEnv(t)
	key, id := accesstest.Key(t, e.pool, e.sam, access.ScopeListAdd)
	g := e.ok(key)
	if g.ID != id || g.Kind != access.KindKey || g.ExpiresAt == nil || !g.Allows([]string{access.ScopeListAdd, access.ScopeListWrite}) ||
		g.Allows([]string{access.ScopeListWrite}) || !g.Allows(nil) {
		t.Errorf("grant = %+v", g)
	}
	e.set(access.FlagStaticKeys, false)
	e.refused("static keys off", key, access.ErrStaticKeysOff)
	e.ok(e.idp.Token(e.sam.Subject, "client-a", listRead))
	e.set(access.FlagStaticKeys, true)
	e.set(access.FlagPublicAPI, false)
	e.refused("API off", key, access.ErrOff)
	e.set(access.FlagPublicAPI, true)
	e.exec(`UPDATE api_access SET expires_at = now() WHERE id = $1`, id)
	e.refused("expired", key, access.ErrInvalidToken)
	e.exec(`UPDATE api_access SET expires_at = now() + interval '1 day', ended_at = now(), ended_by = user_id WHERE id = $1`, id)
	e.refused("revoked", key, access.ErrInvalidToken)
}

func (e *env) set(f *settings.Setting[bool], v bool) {
	e.t.Helper()
	if err := settings.SetValue(e.t.Context(), e.store, f, v, nil); err != nil {
		e.t.Fatal(err)
	}
}

func TestPocketIDDown(t *testing.T) {
	e := newEnv(t)
	now := time.Now()
	e.svc.SetClock(func() time.Time { return now })
	tok := e.idp.Token(e.sam.Subject, "client-a", listRead)
	e.idp.FailKeys.Store(true)
	e.refused("discovery down", tok, access.ErrSignInUnavailable)
	e.idp.FailKeys.Store(false)
	e.refused("discovery not retried at once", tok, access.ErrSignInUnavailable)
	now = now.Add(11 * time.Second)
	e.ok(tok)
	e.idp.FailKeys.Store(true)
	e.ok(tok) // the keys are cached
	now = now.Add(11 * time.Second)
	e.refused("keys down, unknown kid", e.idp.Token(e.sam.Subject, "client-a", listRead, map[string]any{"kid": "k2"}), access.ErrSignInUnavailable)
	e.ok(tok)
}

// Made-up key ids must not turn this server against Pocket ID, also when
// callers hang up or the keys can't be had.
func TestKeyDownloadsAreRare(t *testing.T) {
	e := newEnv(t)
	tok := e.idp.Token(e.sam.Subject, "client-a", listRead)
	e.ok(tok)
	now := time.Now()
	e.svc.SetClock(func() time.Time { return now })
	for _, down := range []bool{false, true} {
		now = now.Add(11 * time.Second)
		e.idp.FailKeys.Store(down)
		before := e.idp.KeyFetches.Load()
		for i := range 20 {
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			_, _ = e.svc.Authenticate(ctx, e.idp.Token(e.sam.Subject, "client-a", listRead, map[string]any{"kid": fmt.Sprint("x", i)}))
		}
		if n := e.idp.KeyFetches.Load() - before; n != 1 {
			t.Errorf("down %v: %d downloads", down, n)
		}
	}
	e.ok(tok)
}

func TestRateLimits(t *testing.T) {
	e := newEnv(t)
	now := time.Now()
	e.svc.SetClock(func() time.Time { return now })
	if err := settings.SetValue(t.Context(), e.store, access.SettingRequestsPerMinute, 3, nil); err != nil {
		t.Fatal(err)
	}
	key, _ := accesstest.Key(t, e.pool, e.sam, listRead...)
	other, _ := accesstest.Key(t, e.pool, e.sam, listRead...)
	for range 3 {
		e.ok(key)
	}
	now = now.Add(20 * time.Second)
	_, _, err := e.auth("192.0.2.1", key)
	var ae *access.Error
	if !errors.As(err, &ae) || !errors.Is(err, access.ErrRateLimited) || ae.RetryAfter != 40*time.Second {
		t.Fatalf("fourth = %+v", err)
	}
	e.ok(other) // its own budget
	now = now.Add(40 * time.Second)
	e.ok(key)

	// Made-up tokens from one address get 429 after a while; good ones don't.
	for i := range 30 {
		if _, _, err := e.auth("2001:db8::1", e.idp.Token(e.sam.Subject, "client-a", listRead, map[string]any{"kid": fmt.Sprint("x", i)})); !errors.Is(err, access.ErrInvalidToken) {
			t.Fatalf("try %d: %v", i, err)
		}
	}
	fetched := e.idp.KeyFetches.Load()
	if _, _, err := e.auth("2001:db8::2", e.idp.Token(e.sam.Subject, "client-a", listRead, map[string]any{"kid": "y"})); !errors.Is(err, access.ErrRateLimited) {
		t.Errorf("31st, same /64: %v", err)
	}
	if n := e.idp.KeyFetches.Load(); n != fetched {
		t.Errorf("keys fetched %d more times", n-fetched)
	}
	if _, _, err := e.auth("2001:db8::1", other); err != nil {
		t.Errorf("a good key from that address: %v", err)
	}
}

func TestNames(t *testing.T) {
	e := newEnv(t)
	if err := settings.SetValue(t.Context(), e.store, access.SettingScriptClientID, "scripts-id", nil); err != nil {
		t.Fatal(err)
	}
	kim := accesstest.NewPerson(t, e.pool, "Kim")
	for client, want := range map[string]string{
		"scripts-id": "Stockpot scripts",
		"https://assistant.example.com/client.json": "assistant.example.com",
		"abc": "New app",
	} {
		if g := e.ok(e.idp.Token(e.sam.Subject, client, listRead)); g.Name != want {
			t.Errorf("%s is called %q, want %q", client, g.Name, want)
		}
	}
	e.exec(`UPDATE api_access SET name = 'Hallway screen' WHERE client_id = 'abc'`)
	e.exec(`UPDATE api_access SET name = 'Private' WHERE client_id = 'scripts-id'`)
	if g := e.ok(e.idp.Token(kim.Subject, "abc", listRead)); g.Name != "New app" {
		t.Errorf("a stranger's connection is called %q", g.Name)
	}
	if g := e.ok(e.idp.Token(kim.Subject, "scripts-id", listRead)); g.Name != "Stockpot scripts" {
		t.Errorf("a stranger's scripts are called %q", g.Name)
	}
	lee := accesstest.NewPerson(t, e.pool, "Lee")
	e.exec(`INSERT INTO membership (user_id, household_id, role) VALUES ($1, $2, 'member')`, lee.ID, e.sam.Household)
	if g := e.ok(e.idp.Token(lee.Subject, "abc", listRead)); g.Name != "Hallway screen" {
		t.Errorf("a household member's connection is called %q", g.Name)
	}
}

func TestManage(t *testing.T) {
	e := newEnv(t)
	kim := accesstest.NewPerson(t, e.pool, "Kim")
	sam, admin := session(t, e.sam, identity.SystemUser), session(t, kim, identity.SystemAdmin)
	tok := e.idp.Token(e.sam.Subject, "client-a", listRead)
	id := e.ok(tok).ID
	cabin := accesstest.NewHousehold(t, e.pool, e.sam.ID, "Cabin")
	name := "  Hallway   screen "

	got, err := e.svc.Update(sam, id, &name, &cabin)
	if err != nil || got.Name != "Hallway screen" || got.HouseholdName != "Cabin" {
		t.Fatalf("update = %+v, %v", got, err)
	}
	if g := e.ok(tok); g.Principal.HouseholdID != cabin || g.Name != "Hallway screen" {
		t.Errorf("grant after the move = %+v", g)
	}
	if _, err := e.svc.Update(sam, id, nil, &kim.Household); !errors.Is(err, identity.ErrNotFound) {
		t.Errorf("moving to someone else's household: %v", err)
	}
	for what, err := range map[string]error{
		"update": second(e.svc.Update(session(t, kim, identity.SystemAdmin), id, &name, nil)),
		"end":    second(e.svc.End(admin, id)),
		"allow":  second(e.svc.Allow(admin, id)),
	} {
		if !errors.Is(err, identity.ErrNotFound) {
			t.Errorf("%s of someone else's: %v", what, err)
		}
	}
	for what, err := range map[string]error{
		"list": second(e.svc.AdminList(sam)), "end": second(e.svc.AdminEnd(sam, id)), "allow": second(e.svc.AdminAllow(sam, id)),
	} {
		if !errors.Is(err, identity.ErrForbidden) {
			t.Errorf("admin %s by a user: %v", what, err)
		}
	}

	// Disconnect and allow again.
	if _, err := e.svc.End(sam, id); err != nil {
		t.Fatal(err)
	}
	e.refused("after Disconnect", tok, access.ErrDisconnected)
	if _, err := e.svc.Allow(sam, id); err != nil {
		t.Fatal(err)
	}
	e.ok(tok)
	// An admin takes over what Sam ended; Sam can't undo that.
	for _, end := range []func() (access.Entry, error){
		func() (access.Entry, error) { return e.svc.End(sam, id) },
		func() (access.Entry, error) { return e.svc.AdminEnd(admin, id) },
		func() (access.Entry, error) { return e.svc.End(sam, id) },
	} {
		if got, err = end(); err != nil {
			t.Fatal(err)
		}
	}
	if !got.EndedByOther() {
		t.Error("Sam took the end back from the admin")
	}
	if _, err := e.svc.Allow(sam, id); !errors.Is(err, access.ErrAdminEnded) {
		t.Errorf("allow after an admin ended it: %v", err)
	}
	if _, err := e.svc.AdminAllow(admin, id); err != nil {
		t.Fatal(err)
	}
	e.ok(tok)

	// A connected app can't manage access, even if it were wired up.
	g := e.ok(tok)
	if _, err := e.svc.List(access.WithGrant(t.Context(), g)); !errors.Is(err, identity.ErrForbidden) {
		t.Errorf("an app listing access: %v", err)
	}
}

func second[T any](_ T, err error) error { return err }

func TestCreateKey(t *testing.T) {
	e := newEnv(t)
	sam := session(t, e.sam, identity.SystemUser)
	in := access.NewKey{Name: "Script", Scopes: []string{access.ScopeListRead}, HouseholdID: e.sam.Household, Days: 90}
	entry, key, err := e.svc.CreateKey(sam, in)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(key, "stockpot_key_") || len(key) != len("stockpot_key_")+43 || entry.ExpiresAt == nil ||
		time.Until(*entry.ExpiresAt).Round(time.Hour) != 90*24*time.Hour {
		t.Errorf("key of %d characters, %+v", len(key), entry)
	}
	if g := e.ok(key); g.ID != entry.ID {
		t.Errorf("grant = %+v", g)
	}
	if n := e.count(`SELECT count(*) FROM audit_event WHERE after::text LIKE '%' || $1 || '%' OR before::text LIKE '%' || $1 || '%'`, key[13:]); n != 0 {
		t.Error("the key is in the audit log")
	}
	if n := e.count(`SELECT count(*) FROM api_access a WHERE a::text LIKE '%' || $1 || '%'`, key[13:]); n != 0 {
		t.Error("the key is stored")
	}

	kim := accesstest.NewPerson(t, e.pool, "Kim")
	var bad *identity.ValidationError
	for name, c := range map[string]func(*access.NewKey){
		"no scope":      func(k *access.NewKey) { k.Scopes = nil },
		"unknown scope": func(k *access.NewKey) { k.Scopes = []string{access.ScopeListRead, "admin"} },
		"no name":       func(k *access.NewKey) { k.Name = " " },
		"long name":     func(k *access.NewKey) { k.Name = strings.Repeat("x", 61) },
		"NUL in name":   func(k *access.NewKey) { k.Name = "a\x00b" },
		"no expiry":     func(k *access.NewKey) { k.Days = 0 },
		"too long":      func(k *access.NewKey) { k.Days = 366 },
	} {
		k := in
		c(&k)
		if _, _, err := e.svc.CreateKey(sam, k); !errors.As(err, &bad) {
			t.Errorf("%s: %v", name, err)
		}
	}
	k := in
	k.HouseholdID = kim.Household
	if _, _, err := e.svc.CreateKey(sam, k); !errors.Is(err, identity.ErrNotFound) {
		t.Errorf("someone else's household: %v", err)
	}
	if _, err := e.svc.Update(sam, entry.ID, nil, &e.sam.Household); !errors.As(err, &bad) {
		t.Errorf("moving a key: %v", err)
	}

	for range 19 {
		if _, _, err := e.svc.CreateKey(sam, in); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := e.svc.CreateKey(sam, in); !errors.Is(err, access.ErrTooManyKeys) {
		t.Errorf("21st key: %v", err)
	}
	if _, err := e.svc.End(sam, entry.ID); err != nil {
		t.Fatal(err)
	}
	e.refused("after Revoke", key, access.ErrInvalidToken)
	if _, err := e.svc.Allow(sam, entry.ID); !errors.Is(err, access.ErrKeyEnded) {
		t.Errorf("allowing a key: %v", err)
	}
	if es, err := e.svc.List(sam); err != nil || len(es) != 19 {
		t.Errorf("%d listed, %v; a revoked key must be gone", len(es), err)
	}

	e.set(access.FlagStaticKeys, false)
	if _, _, err := e.svc.CreateKey(sam, in); !errors.Is(err, access.ErrStaticKeysOff) {
		t.Errorf("keys off: %v", err)
	}
	e.set(access.FlagPublicAPI, false)
	if _, _, err := e.svc.CreateKey(sam, in); !errors.Is(err, access.ErrOff) {
		t.Errorf("API off: %v", err)
	}
}

func TestSweeperKeepsDisconnectedApps(t *testing.T) {
	e := newEnv(t)
	e.ok(e.idp.Token(e.sam.Subject, "client-a", listRead))
	_, expired := accesstest.Key(t, e.pool, e.sam, listRead...)
	_, revoked := accesstest.Key(t, e.pool, e.sam, listRead...)
	accesstest.Key(t, e.pool, e.sam, listRead...)
	e.exec(`UPDATE api_access SET ended_at = now() - interval '60 days', ended_by = user_id WHERE kind = 'oauth' OR id = $1`, revoked)
	e.exec(`UPDATE api_access SET expires_at = now() - interval '60 days' WHERE id = $1`, expired)
	n, err := access.Sweepers(e.pool)[0].Sweep(t.Context(), time.Now().AddDate(0, 0, -30))
	if err != nil || n != 2 || e.count(`SELECT count(*) FROM api_access`) != 2 {
		t.Errorf("swept %d, %v", n, err)
	}
}

func TestSettingValidation(t *testing.T) {
	e := newEnv(t)
	for url, ok := range map[string]bool{
		"": true, "https://www.icloud.com/shortcuts/abc": true,
		"http://www.icloud.com/shortcuts/abc": false, "https://icloud.com/shortcuts/abc": false,
		"https://www.icloud.com/shortcuts/": false, "https://www.icloud.com.example.com/shortcuts/abc": false,
		"https://a@www.icloud.com/shortcuts/abc": false, "https://www.icloud.com/other": false,
	} {
		if err := settings.SetValue(t.Context(), e.store, access.SettingSiriShortcutURL, url, nil); (err == nil) != ok {
			t.Errorf("%q: %v", url, err)
		}
	}
}
