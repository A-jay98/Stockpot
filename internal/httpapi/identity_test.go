package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/identity/pocketid"
	"github.com/a-jay98/stockpot/internal/identity/pocketid/pocketidtest"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/syncdb"
	"github.com/a-jay98/stockpot/internal/testdb"
)

const (
	identityOrigin = "https://stockpot.test"
	usersGroup     = "stockpot_users"
	adminsGroup    = "stockpot_admins"
)

type env struct {
	t     *testing.T
	h     http.Handler
	pool  *pgxpool.Pool
	store *settings.Store
	svc   *identity.Service
	idp   *pocketidtest.Server
}

// envOptions change newEnv's setup.
type envOptions struct {
	noSignIn  bool // no Pocket ID client
	noSignups bool // no API key for signup links
}

func newEnv(t *testing.T) *env { return newEnvWith(t, envOptions{}) }

func newEnvWith(t *testing.T, o envOptions) *env {
	t.Helper()
	pool := testdb.New(t)
	store, err := settings.NewStore(pool, []byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	origin, _ := url.Parse(identityOrigin)
	idp := pocketidtest.New(t)
	deps := identity.Deps{
		Pool: pool, Settings: store, PublicURL: origin,
		Groups: identity.Groups{Users: usersGroup, Admins: adminsGroup, UsersID: pocketidtest.UsersGroupID},
	}
	if !o.noSignIn {
		pid, err := pocketid.New(pocketid.Config{
			Issuer: idp.Issuer, ClientID: pocketidtest.ClientID, ClientSecret: pocketidtest.ClientSecret,
			RedirectURL: identityOrigin + "/api/v1/auth/callback",
		})
		if err != nil {
			t.Fatal(err)
		}
		deps.Provider, deps.AccountURL = pid, idp.Issuer+"/settings/account"
		if !o.noSignups {
			if deps.Signups, err = pocketid.NewSignupClient(idp.Issuer, pocketidtest.APIKey, nil); err != nil {
				t.Fatal(err)
			}
		}
	}
	svc, err := identity.NewService(deps)
	if err != nil {
		t.Fatal(err)
	}
	reg := commands.NewRegistry()
	catalog.Register(reg, resolve.Resolver{})
	syncStore, err := syncdb.New(t.Context(), pool)
	if err != nil {
		t.Fatal(err)
	}
	h := newHandler(t, NewServer(Deps{Identity: svc, Commands: commands.NewService(pool, reg), Sync: syncStore}), Options{
		PublicURL: origin, Session: SessionLoader(svc), Authorizer: IdentityAuthorizer{},
	})
	return &env{t: t, h: h, pool: pool, store: store, svc: svc, idp: idp}
}

// client is one browser: a session cookie and a login cookie.
type client struct {
	e      *env
	cookie string
	login  string
}

func (e *env) client() *client { return &client{e: e} }

var subjects atomic.Int64

// person is a new Pocket ID account in groups.
func person(name string, groups ...string) pocketidtest.User {
	return pocketidtest.User{Subject: fmt.Sprintf("sub-%d", subjects.Add(1)), Name: name, Groups: groups}
}

// do sends a request to /api+path (path may carry a query).
func (c *client) do(method, path string, body any) *httptest.ResponseRecorder {
	c.e.t.Helper()
	var r *http.Request
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			c.e.t.Fatal(err)
		}
		r = httptest.NewRequestWithContext(c.e.t.Context(), method, "/api"+path, bytes.NewReader(b))
		r.Header.Set("Content-Type", "application/json")
	} else {
		r = httptest.NewRequestWithContext(c.e.t.Context(), method, "/api"+path, nil)
	}
	r.Header.Set("Origin", identityOrigin)
	if c.cookie != "" {
		r.AddCookie(&http.Cookie{Name: identity.SessionCookie, Value: c.cookie})
	}
	if c.login != "" {
		r.AddCookie(&http.Cookie{Name: identity.LoginCookie, Value: c.login})
	}
	rec := do(c.e.h, r)
	for _, sc := range rec.Result().Cookies() {
		if sc.Name == identity.LoginCookie {
			c.login = sc.Value
		}
		if sc.Name == identity.SessionCookie {
			if sc.MaxAge < 0 || sc.Value == "" {
				c.cookie = ""
			} else {
				c.cookie = sc.Value
			}
		}
	}
	return rec
}

// ok calls and decodes a 2xx answer into out (may be nil).
func (c *client) ok(method, path string, body, out any) {
	c.e.t.Helper()
	rec := c.do(method, path, body)
	if rec.Code < 200 || rec.Code > 299 {
		c.e.t.Fatalf("%s %s = %d: %s", method, path, rec.Code, rec.Body)
	}
	if out != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
			c.e.t.Fatal(err)
		}
	}
}

// fail expects a problem with status and code.
func (c *client) fail(method, path string, body any, status int, code string) {
	c.e.t.Helper()
	rec := c.do(method, path, body)
	if rec.Code != status {
		c.e.t.Fatalf("%s %s = %d, want %d: %s", method, path, rec.Code, status, rec.Body)
	}
	if p := decodeProblem(c.e.t, rec); p.Code != code {
		c.e.t.Fatalf("%s %s code = %q, want %q", method, path, p.Code, code)
	}
}

// redirect GETs path and returns the 302's Location.
func (c *client) redirect(path string) string {
	c.e.t.Helper()
	rec := c.do(http.MethodGet, path, nil)
	if rec.Code != http.StatusFound {
		c.e.t.Fatalf("GET %s = %d, want 302: %s", path, rec.Code, rec.Body)
	}
	return rec.Header().Get("Location")
}

// startLogin begins a sign-in and returns Pocket ID's authorize URL.
func (c *client) startLogin(returnTo string) string {
	c.e.t.Helper()
	path := "/v1/auth/login"
	if returnTo != "" {
		path += "?returnTo=" + url.QueryEscape(returnTo)
	}
	return c.redirect(path)
}

// callback follows Pocket ID's redirect back and returns where Stockpot
// sends the browser next.
func (c *client) callback(cbURL string) string {
	c.e.t.Helper()
	if !strings.HasPrefix(cbURL, identityOrigin+"/api/") {
		c.e.t.Fatalf("callback %q is not Stockpot's", cbURL)
	}
	return c.redirect(strings.TrimPrefix(cbURL, identityOrigin+"/api"))
}

// signIn runs a whole sign-in as u and returns where it ended.
func (c *client) signIn(u pocketidtest.User) string {
	c.e.t.Helper()
	return c.callback(c.e.idp.Authorize(c.startLogin(""), u))
}

func (c *client) me() Me {
	c.e.t.Helper()
	var me Me
	c.ok(http.MethodGet, "/v1/me", nil, &me)
	return me
}

// setupAdmin signs in an admin who starts the family "Home".
func (e *env) setupAdmin() (*client, Me) {
	e.t.Helper()
	admin := e.client()
	if loc := admin.signIn(person("AJ", adminsGroup)); loc != "/" {
		e.t.Fatalf("admin sign-in ended at %q", loc)
	}
	var me Me
	admin.ok(http.MethodPost, "/v1/households", map[string]any{"name": "Home"}, &me)
	return admin, me
}

// user signs in a new member of the users group (no family yet).
func (e *env) user(name string) *client {
	e.t.Helper()
	c := e.client()
	if loc := c.signIn(person(name, usersGroup)); loc != "/" {
		e.t.Fatalf("sign-in ended at %q", loc)
	}
	return c
}

// joined signs in a new user and joins them with an invite code.
func (e *env) joined(name, code string) (*client, Me) {
	e.t.Helper()
	c := e.user(name)
	var me Me
	c.ok(http.MethodPost, "/v1/invites/join", map[string]any{"code": code}, &me)
	return c, me
}

func (e *env) auditCount(action string) int {
	e.t.Helper()
	var n int
	if err := e.pool.QueryRow(context.Background(), "SELECT count(*) FROM audit_event WHERE action = $1", action).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

func (e *env) invite(c *client, role string) InviteCreated {
	e.t.Helper()
	var inv InviteCreated
	c.ok(http.MethodPost, "/v1/invites", map[string]any{"role": role, "note": "for the test"}, &inv)
	return inv
}

func loginErrorOf(t *testing.T, loc string) string {
	t.Helper()
	u, err := url.Parse(loc)
	if err != nil || u.Path != "/login" {
		t.Fatalf("redirect %q is not /login", loc)
	}
	return u.Query().Get("error")
}

func TestSignInAndLogout(t *testing.T) {
	e := newEnv(t)
	anon := e.client()

	var meta Meta
	anon.ok(http.MethodGet, "/v1/meta", nil, &meta)
	if !meta.SignIn.Configured || !meta.SignIn.SignupConfigured || meta.SignIn.AccountUrl == nil || *meta.SignIn.AccountUrl != e.idp.Issuer+"/settings/account" {
		t.Fatalf("meta sign-in %+v", meta.SignIn)
	}

	// Not in a Stockpot group: no account, no session.
	outsider := e.client()
	if code := loginErrorOf(t, outsider.signIn(person("Out", "other"))); code != "not_in_group" || outsider.cookie != "" {
		t.Fatalf("outsider: %q, cookie %q", code, outsider.cookie)
	}
	if e.auditCount("auth.login.denied") != 1 {
		t.Fatal("denied sign-in not audited")
	}

	// The admins group makes an admin, with no family yet.
	ajID := person("AJ", adminsGroup)
	admin := e.client()
	if loc := admin.signIn(ajID); loc != "/" {
		t.Fatalf("ended at %q", loc)
	}
	me := admin.me()
	if me.User.Status != UserStatusActive || me.User.SystemRole != SystemRoleAdmin || me.User.DisplayName != "AJ" ||
		len(me.Households) != 0 || me.ActiveHouseholdId != nil {
		t.Fatalf("after first sign-in: %+v", me)
	}

	// Logout ends the session.
	admin.ok(http.MethodPost, "/v1/auth/logout", nil, nil)
	if admin.cookie != "" {
		t.Fatal("logout did not clear the cookie")
	}
	admin.fail(http.MethodGet, "/v1/me", nil, http.StatusUnauthorized, "unauthenticated")

	// Signing back in finds the same user; the name follows Pocket ID, and
	// returnTo is kept when it's a same-origin path.
	ajID.Name = "AJ Amadi"
	if loc := admin.callback(e.idp.Authorize(admin.startLogin("/invite?x=1"), ajID)); loc != "/invite?x=1" {
		t.Fatalf("returnTo: ended at %q", loc)
	}
	again := admin.me()
	if again.User.Id != me.User.Id || again.User.DisplayName != "AJ Amadi" {
		t.Fatalf("second sign-in: %+v", again.User)
	}
	for _, bad := range []string{"https://evil.test/", "//evil.test", "/\\evil.test", "invite"} {
		c := e.client()
		if loc := c.callback(e.idp.Authorize(c.startLogin(bad), person("X", usersGroup))); loc != "/" {
			t.Errorf("returnTo %q ended at %q", bad, loc)
		}
	}
	for action, want := range map[string]int{"user.create": 5, "auth.login": 6, "auth.logout": 1, "user.update": 1} {
		if got := e.auditCount(action); got != want {
			t.Errorf("audit %s: %d rows, want %d", action, got, want)
		}
	}
}

func TestSignInFailures(t *testing.T) {
	e := newEnv(t)
	c := e.client()

	// A callback is single use, and an unknown state is refused.
	cb := e.idp.Authorize(c.startLogin(""), person("Sam", usersGroup))
	c.callback(cb)
	if code := loginErrorOf(t, e.client().callback(cb)); code != "ceremony_expired" {
		t.Fatalf("replayed callback: %q", code)
	}
	if code := loginErrorOf(t, c.redirect("/v1/auth/callback?code=x&state="+uuid.NewString())); code != "ceremony_expired" {
		t.Fatalf("unknown state: %q", code)
	}
	// A sign-in only finishes in the browser that started it, whether the
	// other one has no login cookie or its own.
	for _, started := range []bool{false, true} {
		victim := e.client()
		if started {
			victim.startLogin("")
		}
		cb := e.idp.Authorize(e.client().startLogin(""), person("Mallory", usersGroup))
		if code := loginErrorOf(t, victim.callback(cb)); code != "ceremony_expired" || victim.cookie != "" {
			t.Fatalf("someone else's callback (started %v): %q, cookie %q", started, code, victim.cookie)
		}
	}
	// Two tabs: starting a second sign-in doesn't break the first.
	tabs, who := e.client(), person("Tab", usersGroup)
	first := e.idp.Authorize(tabs.startLogin("/list"), who)
	tabs.startLogin("")
	if loc := tabs.callback(first); loc != "/list" {
		t.Fatalf("first of two sign-ins ended at %q", loc)
	}
	// Pocket ID says no.
	if code := loginErrorOf(t, c.redirect("/v1/auth/callback?error=access_denied&state=x")); code != "access_denied" {
		t.Fatalf("access_denied: %q", code)
	}
	// A code Pocket ID won't redeem, and Pocket ID failing.
	u, _ := url.Parse(e.idp.Authorize(c.startLogin(""), person("Kim", usersGroup)))
	q := u.Query()
	q.Set("code", "forged")
	if code := loginErrorOf(t, c.redirect("/v1/auth/callback?"+q.Encode())); code != "signin_rejected" {
		t.Fatalf("forged code: %q", code)
	}
	e.idp.FailToken = http.StatusInternalServerError
	loc := c.callback(e.idp.Authorize(c.startLogin("/kitchen"), person("Lee", usersGroup)))
	if code := loginErrorOf(t, loc); code != "idp_unavailable" || !strings.Contains(loc, "next=%2Fkitchen") {
		t.Fatalf("Pocket ID down: %q", loc)
	}
	if e.auditCount("auth.login.failed") != 1 {
		t.Fatalf("failed sign-ins audited %d times", e.auditCount("auth.login.failed"))
	}

	// Without a configured client the sign-in page explains.
	off := newEnvWith(t, envOptions{noSignIn: true})
	if code := loginErrorOf(t, off.client().redirect("/v1/auth/login")); code != "signin_not_configured" {
		t.Fatalf("not configured: %q", code)
	}
	var meta Meta
	off.client().ok(http.MethodGet, "/v1/meta", nil, &meta)
	if meta.SignIn.Configured || meta.SignIn.AccountUrl != nil {
		t.Fatalf("meta %+v", meta.SignIn)
	}
}

func TestOldAdminIsClaimed(t *testing.T) {
	e := newEnv(t)
	// An admin and their family from the passkey days.
	var oldAdmin, home uuid.UUID
	err := e.pool.QueryRow(t.Context(), `WITH u AS (
			INSERT INTO app_user (id, display_name, status, system_role) VALUES (gen_random_uuid(), 'Old AJ', 'active', 'admin') RETURNING id),
		h AS (INSERT INTO household (id, name, created_by) SELECT gen_random_uuid(), 'Home', id FROM u RETURNING id, created_by)
		INSERT INTO membership (user_id, household_id, role) SELECT created_by, id, 'owner' FROM h RETURNING user_id, household_id`).Scan(&oldAdmin, &home)
	if err != nil {
		t.Fatal(err)
	}
	// A plain user doesn't claim it.
	if me := e.user("Sam").me(); me.User.Id == oldAdmin {
		t.Fatal("a user claimed the old admin")
	}
	admin := e.client()
	admin.signIn(person("AJ", adminsGroup, usersGroup))
	me := admin.me()
	if me.User.Id != oldAdmin || me.User.DisplayName != "AJ" || me.ActiveHouseholdId == nil || *me.ActiveHouseholdId != home ||
		me.Households[0].Role != HouseholdRoleOwner {
		t.Fatalf("claimed admin %+v", me)
	}
	if e.auditCount("auth.link.claim_admin") != 1 {
		t.Fatal("claim not audited")
	}
	// A second admin is someone new.
	other := e.client()
	other.signIn(person("Co-admin", adminsGroup))
	if other.me().User.Id == oldAdmin {
		t.Fatal("second admin got the old account too")
	}
}

func TestGroupsSetTheRole(t *testing.T) {
	e := newEnv(t)
	who := person("Robin", usersGroup, adminsGroup)
	c := e.client()
	c.signIn(who)
	if c.me().User.SystemRole != SystemRoleAdmin {
		t.Fatal("admins group did not make an admin")
	}
	c.ok(http.MethodGet, "/v1/admin/users", nil, nil)
	who.Groups = []string{usersGroup}
	c.signIn(who)
	if c.me().User.SystemRole != SystemRoleUser {
		t.Fatal("leaving the admins group kept admin")
	}
	c.fail(http.MethodGet, "/v1/admin/users", nil, http.StatusForbidden, "forbidden")
	if e.auditCount("user.role.change") != 1 {
		t.Fatal("role change not audited")
	}
}

func TestStartFamily(t *testing.T) {
	e := newEnv(t)
	c := e.user("Ana")
	c.fail(http.MethodGet, "/v1/household/members", nil, http.StatusConflict, "no_household")
	c.fail(http.MethodPost, "/v1/households", map[string]any{"name": "  "}, http.StatusUnprocessableEntity, "invalid_value")
	var me Me
	c.ok(http.MethodPost, "/v1/households", map[string]any{"name": " The   Parks "}, &me)
	if len(me.Households) != 1 || me.Households[0].Name != "The Parks" || me.Households[0].Role != HouseholdRoleOwner ||
		me.ActiveHouseholdId == nil || *me.ActiveHouseholdId != me.Households[0].HouseholdId {
		t.Fatalf("after start %+v", me)
	}
	if got := c.me(); got.ActiveHouseholdId == nil {
		t.Fatal("new family not active for the session")
	}
	c.fail(http.MethodPost, "/v1/households", map[string]any{"name": "Second"}, http.StatusConflict, "has_family")
	e.client().fail(http.MethodPost, "/v1/households", map[string]any{"name": "X"}, http.StatusUnauthorized, "unauthenticated")
}

func TestInviteJoinAndSignupLinks(t *testing.T) {
	e := newEnv(t)
	admin, adminMe := e.setupAdmin()
	inv := e.invite(admin, "member")
	if !strings.HasPrefix(inv.Url, identityOrigin+"/invite#") || inv.Invite.Status != InviteStatusPending {
		t.Fatalf("invite %+v", inv)
	}

	anon := e.client()
	var info InviteInfo
	anon.ok(http.MethodPost, "/v1/invites/inspect", map[string]any{"code": inv.Code}, &info)
	if info.HouseholdName != "Home" || info.Role != HouseholdRoleMember {
		t.Fatalf("invite info %+v", info)
	}

	// New to Pocket ID: a one-use signup link into the users group, valid
	// at most a day. Asking again replaces the link.
	var link SignupLink
	anon.ok(http.MethodPost, "/v1/invites/signup", map[string]any{"code": inv.Code}, &link)
	if !strings.HasPrefix(link.Url, e.idp.Issuer+"/st/tok-") || time.Until(link.ExpiresAt) > 24*time.Hour+time.Minute {
		t.Fatalf("signup link %+v", link)
	}
	anon.ok(http.MethodPost, "/v1/invites/signup", map[string]any{"code": inv.Code}, &link)
	toks := e.idp.SignupTokens()
	if len(toks) != 2 || !toks[0].Deleted || toks[1].Deleted || toks[1].UseLimit != 1 ||
		len(toks[1].Groups) != 1 || toks[1].Groups[0] != pocketidtest.UsersGroupID || toks[1].TTL > 24*time.Hour {
		t.Fatalf("signup tokens %+v", toks)
	}
	anon.fail(http.MethodPost, "/v1/invites/signup", map[string]any{"code": "nope"}, http.StatusGone, "invite_invalid")

	// They sign up, sign in and join; the link is deleted and the invite used.
	guest, me := e.joined("Sam", inv.Code)
	if me.User.Status != UserStatusActive || len(me.Households) != 1 || *me.ActiveHouseholdId != *adminMe.ActiveHouseholdId ||
		me.Households[0].Role != HouseholdRoleMember {
		t.Fatalf("joined %+v", me)
	}
	if toks := e.idp.SignupTokens(); !toks[1].Deleted {
		t.Fatal("used invite's signup link not deleted")
	}
	e.client().fail(http.MethodPost, "/v1/invites/inspect", map[string]any{"code": inv.Code}, http.StatusGone, "invite_invalid")
	guest.fail(http.MethodPost, "/v1/invites/join", map[string]any{"code": inv.Code}, http.StatusGone, "invite_invalid")
	// Members can't invite.
	guest.fail(http.MethodPost, "/v1/invites", map[string]any{"role": "member"}, http.StatusForbidden, "forbidden")

	// Revoking deletes the invite's link too.
	inv2 := e.invite(admin, "owner")
	anon.ok(http.MethodPost, "/v1/invites/signup", map[string]any{"code": inv2.Code}, &link)
	admin.ok(http.MethodDelete, "/v1/invites/"+inv2.Invite.Id.String(), nil, nil)
	if toks := e.idp.SignupTokens(); !toks[len(toks)-1].Deleted {
		t.Fatal("revoked invite's signup link not deleted")
	}
	admin.fail(http.MethodDelete, "/v1/invites/"+inv2.Invite.Id.String(), nil, http.StatusGone, "invite_invalid")

	// Owners invite to their household and see its invites.
	inv3 := e.invite(admin, "owner")
	owner, _ := e.joined("Kim", inv3.Code)
	e.invite(owner, "member")
	var invs []Invite
	owner.ok(http.MethodGet, "/v1/invites", nil, &invs)
	if len(invs) != 4 {
		t.Fatalf("owner sees %d invites, want 4", len(invs))
	}
	owner.fail(http.MethodGet, "/v1/invites?all=true", nil, http.StatusForbidden, "forbidden")
	for _, a := range []string{"invite.create", "invite.accept", "invite.signup_link", "invite.revoke"} {
		if e.auditCount(a) == 0 {
			t.Errorf("audit %s missing", a)
		}
	}

	// Without an API key, invites can't make signup links.
	off := newEnvWith(t, envOptions{noSignups: true})
	offAdmin, _ := off.setupAdmin()
	offInv := off.invite(offAdmin, "member")
	off.client().fail(http.MethodPost, "/v1/invites/signup", map[string]any{"code": offInv.Code}, http.StatusServiceUnavailable, "signup_not_configured")
}

func TestHouseholdsAndJoin(t *testing.T) {
	e := newEnv(t)
	admin, adminMe := e.setupAdmin()
	home := *adminMe.ActiveHouseholdId

	// A second household; someone already in one joins it too.
	other, _ := e.joined("Lee", e.invite(admin, "member").Code)
	cabinID := e.createHousehold(t, "Cabin")

	// Admins may invite to any household.
	var inv InviteCreated
	admin.ok(http.MethodPost, "/v1/invites", map[string]any{"role": "member", "householdId": cabinID}, &inv)
	var me Me
	other.ok(http.MethodPost, "/v1/invites/join", map[string]any{"code": inv.Code}, &me)
	if len(me.Households) != 2 || *me.ActiveHouseholdId != cabinID {
		t.Fatalf("after join %+v", me)
	}
	other.ok(http.MethodPut, "/v1/me/household", map[string]any{"householdId": home}, &me)
	if *me.ActiveHouseholdId != home {
		t.Fatal("switch did not stick")
	}
	if me = other.me(); *me.ActiveHouseholdId != home {
		t.Fatal("active household not kept by the session")
	}
	// Not a member: 404.
	admin.fail(http.MethodPut, "/v1/me/household", map[string]any{"householdId": cabinID}, http.StatusNotFound, "not_found")

	var hs []Household
	admin.ok(http.MethodGet, "/v1/admin/households", nil, &hs)
	if len(hs) != 2 {
		t.Fatalf("households %+v", hs)
	}
}

func (e *env) createHousehold(t *testing.T, name string) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := e.pool.QueryRow(t.Context(), "INSERT INTO household (id, name) VALUES (gen_random_uuid(), $1) RETURNING id", name).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestDisablingAndRemovingUsers(t *testing.T) {
	e := newEnv(t)
	admin, adminMe := e.setupAdmin()
	samID := person("Sam", usersGroup)
	sam := e.client()
	sam.signIn(samID)
	sam.ok(http.MethodPost, "/v1/invites/join", map[string]any{"code": e.invite(admin, "member").Code}, nil)
	samMe := sam.me()

	// Disabling signs them out everywhere, and Pocket ID can't sign them back in.
	admin.ok(http.MethodPatch, "/v1/admin/users/"+samMe.User.Id.String(), map[string]any{"status": "disabled"}, nil)
	sam.fail(http.MethodGet, "/v1/me", nil, http.StatusUnauthorized, "unauthenticated")
	if code := loginErrorOf(t, sam.signIn(samID)); code != "account_disabled" {
		t.Fatalf("disabled sign-in: %q", code)
	}
	admin.ok(http.MethodPatch, "/v1/admin/users/"+samMe.User.Id.String(), map[string]any{"status": "active"}, nil)
	sam.signIn(samID)

	// An account from before Pocket ID shows as such and can be removed from
	// its family; its seat frees up.
	var oldID uuid.UUID
	if err := e.pool.QueryRow(t.Context(), `WITH u AS (
			INSERT INTO app_user (id, display_name, status, system_role) VALUES (gen_random_uuid(), 'Old Pat', 'active', 'user') RETURNING id)
		INSERT INTO membership (user_id, household_id, role) SELECT id, $1, 'member' FROM u RETURNING user_id`, *adminMe.ActiveHouseholdId).Scan(&oldID); err != nil {
		t.Fatal(err)
	}
	var users []AdminUser
	admin.ok(http.MethodGet, "/v1/admin/users", nil, &users)
	linked := map[string]bool{}
	for _, u := range users {
		linked[u.DisplayName] = u.PocketId
	}
	if !linked["AJ"] || !linked["Sam"] || linked["Old Pat"] {
		t.Fatalf("pocketId flags %v", linked)
	}
	var removed AdminUser
	admin.ok(http.MethodPost, "/v1/admin/users/"+oldID.String()+"/remove", nil, &removed)
	if removed.Status != UserStatusDisabled || len(removed.Households) != 0 {
		t.Fatalf("removed %+v", removed)
	}
	var members []HouseholdMember
	admin.ok(http.MethodGet, "/v1/household/members", nil, &members)
	if len(members) != 2 {
		t.Fatalf("members after removal %+v", members)
	}
	admin.fail(http.MethodPost, "/v1/admin/users/"+samMe.User.Id.String()+"/remove", nil, http.StatusConflict, "user_linked")
	admin.fail(http.MethodPost, "/v1/admin/users/"+uuid.NewString()+"/remove", nil, http.StatusNotFound, "not_found")
	sam.fail(http.MethodPost, "/v1/admin/users/"+oldID.String()+"/remove", nil, http.StatusForbidden, "forbidden")
	for _, a := range []string{"user.disable", "user.enable", "user.remove", "auth.login.denied"} {
		if e.auditCount(a) != 1 {
			t.Errorf("audit %s: %d rows", a, e.auditCount(a))
		}
	}
}

func TestSessions(t *testing.T) {
	e := newEnv(t)
	ajID := person("AJ", adminsGroup)
	admin := e.client()
	admin.signIn(ajID)

	// Two sessions; revoke the other one.
	phone := e.client()
	phone.signIn(ajID)
	var sessions []Session
	admin.ok(http.MethodGet, "/v1/me/sessions", nil, &sessions)
	var other Session
	current := 0
	for _, s := range sessions {
		if s.Current {
			current++
		} else {
			other = s
		}
	}
	if current != 1 || len(sessions) != 2 {
		t.Fatalf("sessions %+v", sessions)
	}
	e.client().fail(http.MethodDelete, "/v1/me/sessions/"+other.Id.String(), nil, http.StatusUnauthorized, "unauthenticated")
	admin.ok(http.MethodDelete, "/v1/me/sessions/"+other.Id.String(), nil, nil)
	phone.fail(http.MethodGet, "/v1/me", nil, http.StatusUnauthorized, "unauthenticated")
	if e.auditCount("auth.session.revoke") != 1 {
		t.Fatal("revoke not audited")
	}
}

func TestSessionExpiry(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin()
	now := time.Now()
	e.svc.SetClock(func() time.Time { return now })

	// Sliding: use after two minutes pushes the expiry out and re-sends the cookie.
	now = now.Add(2 * time.Minute)
	rec := admin.do(http.MethodGet, "/v1/me", nil)
	if rec.Code != http.StatusOK || len(rec.Result().Cookies()) != 1 {
		t.Fatalf("slide: %d, cookies %v", rec.Code, rec.Result().Cookies())
	}
	// Past expiry (30 days without use): signed out and the cookie cleared.
	now = now.Add(31 * 24 * time.Hour)
	admin.fail(http.MethodGet, "/v1/me", nil, http.StatusUnauthorized, "unauthenticated")
	if admin.cookie != "" {
		t.Fatal("expired cookie not cleared")
	}
}

func TestLastAdminStays(t *testing.T) {
	e := newEnv(t)
	admin, me := e.setupAdmin()
	admin.fail(http.MethodPatch, "/v1/admin/users/"+me.User.Id.String(), map[string]any{"status": "disabled"}, http.StatusConflict, "last_admin")
}

// TestAuthzMatrix checks x-roles for each kind of caller on representative
// operations.
func TestAuthzMatrix(t *testing.T) {
	e := newEnv(t)
	admin, _ := e.setupAdmin()
	member, _ := e.joined("M", e.invite(admin, "member").Code)
	owner, _ := e.joined("O", e.invite(admin, "owner").Code)
	homeless := e.user("H")
	anon := e.client()

	ops := []struct {
		method, path string
		roles        string // callers allowed, of a(dmin) o(wner) m(ember) h(no family) n(obody signed in)
	}{
		{http.MethodGet, "/v1/meta", "aomhn"},
		{http.MethodGet, "/v1/me", "aomh"},
		{http.MethodGet, "/v1/me/sessions", "aomh"},
		{http.MethodGet, "/v1/me/onboarding", "aomh"},
		{http.MethodGet, "/v1/invites", "ao"},
		{http.MethodGet, "/v1/admin/users", "a"},
		{http.MethodGet, "/v1/admin/households", "a"},
		{http.MethodGet, "/v1/admin/families", "a"},
	}
	callers := map[byte]*client{'a': admin, 'o': owner, 'm': member, 'h': homeless, 'n': anon}
	for _, op := range ops {
		for k, c := range callers {
			rec := c.do(op.method, op.path, nil)
			allowed := strings.IndexByte(op.roles, k) >= 0
			switch {
			case allowed && rec.Code != http.StatusOK:
				t.Errorf("%c %s %s = %d, want 200: %s", k, op.method, op.path, rec.Code, rec.Body)
			case !allowed && k == 'n' && rec.Code != http.StatusUnauthorized:
				t.Errorf("anonymous %s %s = %d, want 401", op.method, op.path, rec.Code)
			case !allowed && k != 'n' && rec.Code != http.StatusForbidden:
				t.Errorf("%c %s %s = %d, want 403", k, op.method, op.path, rec.Code)
			}
		}
	}
}
