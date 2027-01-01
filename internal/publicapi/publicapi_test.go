package publicapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/api"
	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/access/accesstest"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/catalog/resolve"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/httpapi"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/inventory"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/shopping"
	"github.com/a-jay98/stockpot/internal/testdb"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

type env struct {
	t     *testing.T
	pool  *pgxpool.Pool
	idp   *accesstest.Issuer
	store *settings.Store
	svc   *access.Service
	api   *Service
	sam   accesstest.Person
	h     http.Handler
	log   *records
	cmds  *commands.Service
}

// records keeps what the access log was given.
type records struct {
	mu  sync.Mutex
	all []httpapi.AccessRecord
}

func (r *records) LogAccess(_ context.Context, rec httpapi.AccessRecord) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.all = append(r.all, rec)
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{t: t, pool: testdb.New(t), idp: accesstest.NewIssuer(t), log: &records{}}
	e.svc, e.store = accesstest.NewService(t, e.pool, e.idp)
	e.sam = accesstest.NewPerson(t, e.pool, "Sam")
	reg := commands.NewRegistry()
	catalog.Register(reg, resolve.Resolver{})
	shopping.Register(reg, resolve.Resolver{})
	inventory.Register(reg, resolve.Resolver{}, func(ctx context.Context, tx pgx.Tx, hh, product uuid.UUID, store *uuid.UUID, at time.Time, qty, unit *string) error {
		return shopping.RecordPurchase(ctx, tx, hh, product, store, uuid.Nil, at, qty, unit)
	})
	e.cmds = commands.NewService(e.pool, reg)
	e.api = &Service{Pool: e.pool, Commands: e.cmds, Resolver: resolve.Resolver{}}
	h, err := NewHandler(e.api, Options{Access: e.svc, AccessLog: e.log})
	if err != nil {
		t.Fatal(err)
	}
	e.h = h
	return e
}

// call sends a request to baseURL+path with a bearer credential ("" for none).
func (e *env) call(method, path, bearer string) *httptest.ResponseRecorder {
	return send(e.t, e.h, method, baseURL+path, bearer, nil)
}

func send(t *testing.T, h http.Handler, method, url, bearer string, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequestWithContext(t.Context(), method, url, bytes.NewReader(body))
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func problem(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) Problem {
	t.Helper()
	var p Problem
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatalf("%d %s: %v", rec.Code, rec.Body, err)
	}
	if rec.Code != status || p.Code != code || p.Status != status || p.Say == nil || *p.Say == "" ||
		rec.Header().Get("Content-Type") != "application/problem+json" {
		t.Errorf("got %d %s, want %d %s", rec.Code, rec.Body, status, code)
	}
	return p
}

func TestMe(t *testing.T) {
	e := newEnv(t)
	key, id := accesstest.Key(t, e.pool, e.sam, access.ScopeListAdd)
	for name, c := range map[string]struct{ bearer, app, scope string }{
		"token": {e.idp.Token(e.sam.Subject, "client-a", []string{access.ScopeListRead}), "New app", "list:read"},
		"key":   {key, "Test key", "list:add"},
	} {
		rec := e.call(http.MethodGet, "/me", c.bearer)
		var me Me
		if err := json.Unmarshal(rec.Body.Bytes(), &me); err != nil || rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", name, rec.Code, rec.Body)
		}
		if me.Person != "Sam" || me.Household != "Home" || me.App != c.app || len(me.Scopes) != 1 || string(me.Scopes[0]) != c.scope || (me.KeyExpiresAt != nil) != (name == "key") {
			t.Errorf("%s: %s", name, rec.Body)
		}
		if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("Access-Control-Allow-Origin") != "*" || rec.Header().Get("Access-Control-Allow-Credentials") != "" {
			t.Errorf("%s: headers %v", name, rec.Header())
		}
	}
	found := false
	for _, r := range e.log.all {
		found = found || (r.Request.AccessID == id && r.Request.UserID == e.sam.ID && r.Route == baseURL+"/me")
	}
	if !found {
		t.Errorf("access log = %+v", e.log.all)
	}
}

func TestRefusals(t *testing.T) {
	e := newEnv(t)
	rec := e.call(http.MethodGet, "/me", "")
	problem(t, rec, http.StatusUnauthorized, "invalid_token")
	if got := rec.Header().Get("WWW-Authenticate"); got != "Bearer" {
		t.Errorf("no credential: WWW-Authenticate %q", got)
	}
	rec = e.call(http.MethodGet, "/me", "stockpot_key_wrong")
	problem(t, rec, http.StatusUnauthorized, "invalid_token")
	if got := rec.Header().Get("WWW-Authenticate"); got != `Bearer error="invalid_token"` {
		t.Errorf("bad key: WWW-Authenticate %q", got)
	}
	problem(t, e.call(http.MethodGet, "/nope", ""), http.StatusNotFound, "not_found")
	problem(t, send(t, e.h, http.MethodGet, "/api/public/v2/me", "", nil), http.StatusNotFound, "not_found")
	problem(t, e.call(http.MethodDelete, "/me", ""), http.StatusMethodNotAllowed, "method_not_allowed")

	key, _ := accesstest.Key(t, e.pool, e.sam, access.ScopeListRead)
	problem(t, e.call(http.MethodGet, "/me?access_token="+key, ""), http.StatusUnauthorized, "invalid_token")
	if err := settings.SetValue(t.Context(), e.store, access.SettingRequestsPerMinute, 1, nil); err != nil {
		t.Fatal(err)
	}
	e.call(http.MethodGet, "/me", key)
	rec = e.call(http.MethodGet, "/me", key)
	problem(t, rec, http.StatusTooManyRequests, "rate_limited")
	if rec.Header().Get("Retry-After") == "" {
		t.Error("no Retry-After")
	}
}

func TestSwitchedOff(t *testing.T) {
	e := newEnv(t)
	key, _ := accesstest.Key(t, e.pool, e.sam, access.ScopeListRead)
	if err := settings.SetValue(t.Context(), e.store, access.FlagPublicAPI, false, nil); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/me", "/openapi.yaml", "/nope"} {
		problem(t, e.call(http.MethodGet, path, key), http.StatusServiceUnavailable, "api_off")
	}
}

func TestContractAndPreflight(t *testing.T) {
	e := newEnv(t)
	rec := e.call(http.MethodGet, "/openapi.yaml", "")
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), api.PublicYAML) {
		t.Errorf("contract: %d, %d bytes", rec.Code, rec.Body.Len())
	}
	rec = e.call(http.MethodOptions, "/me", "")
	if rec.Code != http.StatusNoContent || !strings.Contains(rec.Header().Get("Access-Control-Allow-Headers"), "Authorization") {
		t.Errorf("preflight: %d %v", rec.Code, rec.Header())
	}
}

// Each API takes only its own credential.
func TestCredentialsDontCross(t *testing.T) {
	e := newEnv(t)
	e.exec(`UPDATE app_user SET system_role = 'admin' WHERE id = $1`, e.sam.ID)
	key, _ := accesstest.Key(t, e.pool, e.sam, access.Scopes...)
	tok := e.idp.Token(e.sam.Subject, "client-a", access.Scopes)

	ident, err := identity.NewService(identity.Deps{
		Pool: e.pool, Settings: e.store, PublicURL: mustURL("https://stockpot.example.com"), Groups: identity.Groups{Users: "u", Admins: "a"},
	})
	if err != nil {
		t.Fatal(err)
	}
	app, err := httpapi.NewHandler(httpapi.NewServer(httpapi.Deps{Identity: ident, Access: e.svc}), httpapi.Options{
		Session: httpapi.SessionLoader(ident), Authorizer: httpapi.IdentityAuthorizer{},
	})
	if err != nil {
		t.Fatal(err)
	}
	h := Split(e.h, app)
	const cookie = "session-token"
	e.exec(`INSERT INTO session (id, token_hash, user_id, household_id, provider, expires_at)
		VALUES (gen_random_uuid(), sha256($1), $2, $3, 'pocketid', now() + interval '1 day')`, []byte(cookie), e.sam.ID, e.sam.Household)
	withCookie := func(url string) int {
		r := httptest.NewRequestWithContext(t.Context(), http.MethodGet, url, nil)
		r.AddCookie(&http.Cookie{Name: identity.SessionCookie, Value: cookie})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}
	if got := withCookie("/api/v1/me/api-access"); got != http.StatusOK {
		t.Fatalf("cookie on the app's API = %d", got)
	}
	if got := withCookie("/api/public/v1/me"); got != http.StatusUnauthorized {
		t.Errorf("cookie on the public API = %d", got)
	}
	for _, url := range []string{"/api/v1/me", "/api/v1/me/api-access", "/api/v1/admin/api-access", "/api/v1/admin/overview"} {
		for _, b := range []string{key, tok} {
			if got := send(t, h, http.MethodGet, url, b, nil).Code; got != http.StatusUnauthorized {
				t.Errorf("bearer on %s = %d", url, got)
			}
		}
	}
	for _, b := range []string{key, tok} {
		if got := send(t, h, http.MethodGet, "/api/public/v1/me", b, nil).Code; got != http.StatusOK {
			t.Errorf("bearer on the public API = %d", got)
		}
	}
}

func (e *env) exec(sql string, args ...any) { e.t.Helper(); accesstest.Exec(e.t, e.pool, sql, args...) }

// Every operation with every single scope: allowed, or insufficient_scope.
func TestEveryScope(t *testing.T) {
	e := newEnv(t)
	spec, err := GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	scopes, err := ParseScopes(spec)
	if err != nil {
		t.Fatal(err)
	}
	if err := settings.SetValue(t.Context(), e.store, access.SettingRequestsPerMinute, 6000, nil); err != nil {
		t.Fatal(err)
	}
	// As decided in docs/architecture-public-api.md; a new operation needs a line.
	if want := map[string][]string{
		"GetContract":       {scopePublic},
		"GetMe":             {},
		"GetList":           {access.ScopeListRead},
		"AddListItems":      {access.ScopeListAdd, access.ScopeListWrite},
		"UpdateListItem":    {access.ScopeListWrite},
		"RemoveListItem":    {access.ScopeListWrite},
		"GetKitchen":        {access.ScopeKitchenRead},
		"AddKitchenItems":   {access.ScopeKitchenWrite},
		"UpdateKitchenItem": {access.ScopeKitchenWrite},
	}; fmt.Sprint(scopes) != fmt.Sprint(want) {
		t.Errorf("scopes = %v, want %v", scopes, want)
	}
	keys := map[string]string{}
	for _, s := range access.Scopes {
		keys[s], _ = accesstest.Key(t, e.pool, e.sam, s)
	}
	for path, item := range spec.Paths.Map() {
		url := strings.NewReplacer("{id}", "0190a1b2-0000-7000-8000-0000000000ff").Replace(path)
		for method, op := range item.Operations() {
			need := scopes[op.OperationID]
			for s, key := range keys {
				rec := e.call(method, url, key)
				if allowed := len(need) == 0 || contains(need, s) || contains(need, scopePublic); allowed {
					if rec.Code == http.StatusForbidden || rec.Code == http.StatusUnauthorized {
						t.Errorf("%s %s with %s = %d, want it allowed", method, path, s, rec.Code)
					}
					continue
				}
				if p := problem(t, rec, http.StatusForbidden, "insufficient_scope"); p.RequiredScopes == nil || len(*p.RequiredScopes) != len(need) {
					t.Errorf("%s %s with %s: required_scopes = %v", method, path, s, p.RequiredScopes)
				}
			}
		}
	}
}

func contains(list []string, s string) bool {
	return strings.Contains(" "+strings.Join(list, " ")+" ", " "+s+" ")
}

// The checks around handlers, on a made-up operation with a body and scopes.
func TestScopeAndBodyChecks(t *testing.T) {
	e := newEnv(t)
	spec, err := GetSpec()
	if err != nil {
		t.Fatal(err)
	}
	op := openapi3.NewOperation()
	op.OperationID = "getMe"
	op.Extensions = map[string]any{"x-scopes": []any{access.ScopeListAdd, access.ScopeListWrite}}
	op.RequestBody = &openapi3.RequestBodyRef{Value: openapi3.NewRequestBody().WithRequired(true).WithJSONSchema(
		openapi3.NewObjectSchema().WithProperty("text", openapi3.NewStringSchema()).WithRequired([]string{"text"}))}
	op.Responses = spec.Paths.Value("/me").Get.Responses
	spec.Paths.Set("/me", &openapi3.PathItem{Post: op})
	h, err := newHandler(spec, &Server{svc: &Service{Pool: e.pool}}, Options{Access: e.svc, AccessLog: e.log})
	if err != nil {
		t.Fatal(err)
	}
	read, _ := accesstest.Key(t, e.pool, e.sam, access.ScopeListRead)
	add, _ := accesstest.Key(t, e.pool, e.sam, access.ScopeListAdd)
	rec := send(t, h, http.MethodPost, baseURL+"/me", read, []byte(`{"text":"milk"}`))
	p := problem(t, rec, http.StatusForbidden, "insufficient_scope")
	if p.RequiredScopes == nil || len(*p.RequiredScopes) != 2 {
		t.Errorf("required_scopes = %v", p.RequiredScopes)
	}
	if got := rec.Header().Get("WWW-Authenticate"); got != `Bearer error="insufficient_scope", scope="list:add list:write"` {
		t.Errorf("WWW-Authenticate = %q", got)
	}
	problem(t, send(t, h, http.MethodPost, baseURL+"/me", add, []byte(`{}`)), http.StatusBadRequest, "bad_request")
	big := []byte(`{"text":"` + strings.Repeat("x", maxBodyBytes) + `"}`)
	problem(t, send(t, h, http.MethodPost, baseURL+"/me", add, big), http.StatusRequestEntityTooLarge, "payload_too_large")
}

func TestOperationsMustDeclareScopes(t *testing.T) {
	for name, ext := range map[string]map[string]any{
		"missing":           {},
		"not a list":        {"x-scopes": "list:read"},
		"unknown":           {"x-scopes": []any{"list:delete"}},
		"public and others": {"x-scopes": []any{"public", "list:read"}},
	} {
		spec, err := GetSpec()
		if err != nil {
			t.Fatal(err)
		}
		spec.Paths.Value("/me").Get.Extensions = ext
		if _, err := ParseScopes(spec); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestCredentialsStayOutOfLogs(t *testing.T) {
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	defer slog.SetDefault(old)
	e := newEnv(t)
	key, _ := accesstest.Key(t, e.pool, e.sam, access.ScopeListRead)
	tok := e.idp.Token(e.sam.Subject, "client-a", []string{access.ScopeListRead})
	expired := e.idp.Token(e.sam.Subject, "client-a", nil, map[string]any{"exp": 1})
	wrongAud := e.idp.Token(e.sam.Subject, "client-a", nil, map[string]any{"aud": "x"})
	for _, b := range []string{key, tok, expired, wrongAud, key + "x", tok + "x"} {
		e.call(http.MethodGet, "/me", b)
		e.call(http.MethodGet, "/me?x=1", b)
		e.call(http.MethodGet, "/nope", b)
	}
	e.log.mu.Lock()
	recs, err := json.Marshal(e.log.all)
	e.log.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	var audit string
	if err := e.pool.QueryRow(t.Context(), `SELECT coalesce(string_agg(a::text, ' '), '') FROM audit_event a`).Scan(&audit); err != nil {
		t.Fatal(err)
	}
	for _, b := range []string{key, tok, expired, wrongAud} {
		secret := b[len(b)-20:]
		if strings.Contains(buf.String(), secret) || bytes.Contains(recs, []byte(secret)) || strings.Contains(audit, secret) {
			t.Errorf("a credential was logged")
		}
	}
}

func mustURL(s string) *url.URL {
	u, err := url.Parse(s)
	if err != nil {
		panic(err)
	}
	return u
}
