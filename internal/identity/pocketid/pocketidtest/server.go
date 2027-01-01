// Package pocketidtest is a fake Pocket ID for tests: OIDC discovery, JWKS,
// authorization code + PKCE token exchange with signed ID tokens, and the
// signup-token admin API. Authorize stands in for the browser and the
// passkey at Pocket ID.
package pocketidtest

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
)

// Credentials the fake accepts.
const (
	ClientID     = "stockpot-client"
	ClientSecret = "stockpot-secret"
	APIKey       = "stockpot-api-key" //nolint:gosec // test fixture
	UsersGroupID = "group-users-id"
)

// User is a Pocket ID account.
type User struct {
	Subject string
	Name    string
	Groups  []string
}

// SignupToken is a signup token Stockpot created.
type SignupToken struct {
	ID       string
	TTL      time.Duration
	Groups   []string
	Deleted  bool
	UseLimit int
}

type grant struct {
	user        User
	nonce       string
	challenge   string
	redirectURI string
}

// Server is the fake. Its fields may be read after requests complete.
type Server struct {
	*httptest.Server
	// Issuer is the server's URL (the OIDC issuer).
	Issuer string
	// FailToken makes the token endpoint answer this status.
	FailToken int
	// FailKeys makes discovery and the signing keys answer 503.
	FailKeys atomic.Bool
	// KeyFetches counts downloads of the signing keys.
	KeyFetches atomic.Int64

	t   testing.TB
	key *rsa.PrivateKey

	mu     sync.Mutex
	codes  map[string]grant
	tokens []*SignupToken
}

// New starts a fake Pocket ID, stopped when the test ends.
func New(t testing.TB) *Server {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{t: t, key: key, codes: map[string]grant{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", s.discovery)
	mux.HandleFunc("GET /jwks", s.jwks)
	mux.HandleFunc("POST /token", s.token)
	mux.HandleFunc("POST /api/admin/signup-tokens", s.createSignupToken)
	mux.HandleFunc("DELETE /api/admin/signup-tokens/{id}", s.deleteSignupToken)
	s.Server = httptest.NewServer(mux)
	s.Issuer = s.URL
	t.Cleanup(s.Close)
	return s
}

func (s *Server) discovery(w http.ResponseWriter, _ *http.Request) {
	if s.FailKeys.Load() {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"issuer":                                s.Issuer,
		"authorization_endpoint":                s.Issuer + "/authorize",
		"token_endpoint":                        s.Issuer + "/token",
		"jwks_uri":                              s.Issuer + "/jwks",
		"response_types_supported":              []string{"code"},
		"subject_types_supported":               []string{"public"},
		"id_token_signing_alg_values_supported": []string{"RS256"},
		"code_challenge_methods_supported":      []string{"S256"},
	})
}

func (s *Server) jwks(w http.ResponseWriter, _ *http.Request) {
	s.KeyFetches.Add(1)
	if s.FailKeys.Load() {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, http.StatusOK, jose.JSONWebKeySet{Keys: []jose.JSONWebKey{
		{Key: &s.key.PublicKey, KeyID: "k1", Algorithm: string(jose.RS256), Use: "sig"},
	}})
}

// Authorize plays the browser at Pocket ID: it checks the authorize URL
// Stockpot redirected to, "signs in" as u and returns the callback URL
// Pocket ID would redirect back to.
func (s *Server) Authorize(authURL string, u User) string {
	s.t.Helper()
	au, err := url.Parse(authURL)
	if err != nil {
		s.t.Fatal(err)
	}
	if !strings.HasPrefix(authURL, s.Issuer+"/authorize?") {
		s.t.Fatalf("authorize URL %q is not this server's", authURL)
	}
	q := au.Query()
	scopes := strings.Fields(q.Get("scope"))
	for k, want := range map[string]string{"client_id": ClientID, "response_type": "code", "code_challenge_method": "S256"} {
		if q.Get(k) != want {
			s.t.Fatalf("authorize %s = %q, want %q", k, q.Get(k), want)
		}
	}
	if !slices.Contains(scopes, "openid") || !slices.Contains(scopes, "groups") {
		s.t.Fatalf("authorize scope %q lacks openid or groups", q.Get("scope"))
	}
	for _, k := range []string{"state", "nonce", "code_challenge", "redirect_uri"} {
		if q.Get(k) == "" {
			s.t.Fatalf("authorize URL lacks %s", k)
		}
	}
	code := random()
	s.mu.Lock()
	s.codes[code] = grant{user: u, nonce: q.Get("nonce"), challenge: q.Get("code_challenge"), redirectURI: q.Get("redirect_uri")}
	s.mu.Unlock()
	cb, err := url.Parse(q.Get("redirect_uri"))
	if err != nil {
		s.t.Fatal(err)
	}
	v := cb.Query()
	v.Set("code", code)
	v.Set("state", q.Get("state"))
	cb.RawQuery = v.Encode()
	return cb.String()
}

func (s *Server) token(w http.ResponseWriter, r *http.Request) {
	if s.FailToken != 0 {
		writeJSON(w, s.FailToken, map[string]string{"error": "server_error"})
		return
	}
	if err := r.ParseForm(); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
		return
	}
	id, secret, ok := r.BasicAuth()
	if !ok {
		id, secret = r.PostForm.Get("client_id"), r.PostForm.Get("client_secret")
	}
	if id != ClientID || secret != ClientSecret {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid_client"})
		return
	}
	s.mu.Lock()
	g, found := s.codes[r.PostForm.Get("code")]
	delete(s.codes, r.PostForm.Get("code"))
	s.mu.Unlock()
	sum := sha256.Sum256([]byte(r.PostForm.Get("code_verifier")))
	switch {
	case r.PostForm.Get("grant_type") != "authorization_code", !found,
		g.redirectURI != r.PostForm.Get("redirect_uri"),
		base64.RawURLEncoding.EncodeToString(sum[:]) != g.challenge:
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
		return
	}
	idToken := s.IDToken(g.user, g.nonce)
	writeJSON(w, http.StatusOK, map[string]any{
		"access_token": random(), "token_type": "Bearer", "expires_in": 3600, "id_token": idToken,
	})
}

// IDToken signs an ID token for u.
func (s *Server) IDToken(u User, nonce string) string {
	s.t.Helper()
	now := time.Now()
	return s.Sign("JWT", "k1", map[string]any{
		"iss": s.Issuer, "sub": u.Subject, "aud": ClientID, "nonce": nonce,
		"iat": now.Unix(), "exp": now.Add(time.Hour).Unix(),
		"name": u.Name, "preferred_username": strings.ToLower(strings.ReplaceAll(u.Name, " ", "")),
		"groups": u.Groups,
	})
}

// Sign signs claims as a JWT of type typ. The published key is "k1".
func (s *Server) Sign(typ, keyID string, claims map[string]any) string {
	s.t.Helper()
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.RS256, Key: s.key},
		(&jose.SignerOptions{}).WithType(jose.ContentType(typ)).WithHeader("kid", keyID))
	if err != nil {
		s.t.Fatal(err)
	}
	tok, err := jwt.Signed(signer).Claims(claims).Serialize()
	if err != nil {
		s.t.Fatal(err)
	}
	return tok
}

func (s *Server) createSignupToken(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("X-API-Key") != APIKey {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "bad key"})
		return
	}
	var in struct {
		TTL          int64    `json:"ttl"`
		UsageLimit   int      `json:"usageLimit"`
		UserGroupIDs []string `json:"userGroupIds"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	tok := &SignupToken{ID: random(), TTL: time.Duration(in.TTL) * time.Second, Groups: in.UserGroupIDs, UseLimit: in.UsageLimit}
	s.mu.Lock()
	s.tokens = append(s.tokens, tok)
	s.mu.Unlock()
	writeJSON(w, http.StatusCreated, map[string]any{
		"id": tok.ID, "token": "tok-" + tok.ID, "expiresAt": time.Now().Add(tok.TTL).UTC(), "usageLimit": in.UsageLimit,
	})
}

func (s *Server) deleteSignupToken(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("X-API-Key") != APIKey {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "bad key"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range s.tokens {
		if t.ID == r.PathValue("id") && !t.Deleted {
			t.Deleted = true
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
}

// SignupTokens returns copies of the tokens created so far, oldest first.
func (s *Server) SignupTokens() []SignupToken {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]SignupToken, len(s.tokens))
	for i, t := range s.tokens {
		out[i] = *t
	}
	return out
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func random() string {
	b := make([]byte, 18)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
