package access

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
)

// Verifier checks Pocket ID access tokens (RFC 9068, "at+jwt") meant for one
// resource. It checks them locally with the issuer's published keys: Pocket
// ID's introspection only answers a client about its own tokens.
type Verifier struct {
	// Issuer is Pocket ID's origin. Empty: every token is
	// ErrSignInUnavailable.
	Issuer string
	// Audience is the resource URI a token must be for.
	Audience string
	// Provider names the issuer in identity_link.
	Provider string
	// HTTPClient talks to Pocket ID; nil uses a client with a timeout.
	HTTPClient *http.Client

	now func() time.Time // nil: time.Now

	mu       sync.Mutex
	verifier *oidc.IDTokenVerifier
	failedAt time.Time
}

// Token is a verified access token.
type Token struct {
	Subject  string
	ClientID string
	Scopes   []string
}

// AppItself reports a client credentials token: the app acting as itself,
// with no person behind it.
func (t Token) AppItself() bool { return strings.HasPrefix(t.Subject, "client-") }

// signingAlgs are the algorithms Pocket ID can sign an API's tokens with.
var signingAlgs = []string{oidc.RS256, oidc.PS256, oidc.ES256, oidc.ES384}

// maxToken bounds what is parsed at all.
const maxToken = 8 << 10

// retryDiscovery is how long a failed discovery is remembered, so requests
// don't queue up behind a Pocket ID that is down.
const retryDiscovery = 10 * time.Second

func (v *Verifier) clock() time.Time {
	if v.now != nil {
		return v.now()
	}
	return time.Now()
}

// Verify checks raw. Anything wrong with the token is ErrInvalidToken; not
// being able to fetch the keys is ErrSignInUnavailable. Errors wrap the
// reason for the log and never contain the token.
func (v *Verifier) Verify(ctx context.Context, raw string) (Token, error) {
	if len(raw) > maxToken {
		return Token{}, invalid(errors.New("too long"))
	}
	// Before anything that needs the network. The header is signed, so this
	// holds once the signature does.
	if err := checkType(raw); err != nil {
		return Token{}, invalid(err)
	}
	verifier, err := v.load(ctx)
	if err != nil {
		return Token{}, fmt.Errorf("%w (%w)", ErrSignInUnavailable, err)
	}
	var fetch fetchFailure
	idt, err := verifier.Verify(context.WithValue(ctx, fetchKey{}, &fetch), raw)
	if fetch.err != nil {
		return Token{}, fmt.Errorf("%w (%w)", ErrSignInUnavailable, fetch.err)
	}
	if err != nil {
		return Token{}, invalid(err)
	}
	var c struct {
		ClientID string `json:"client_id"`
		Scope    string `json:"scope"`
	}
	if err := idt.Claims(&c); err != nil {
		return Token{}, invalid(err)
	}
	if idt.Subject == "" || c.ClientID == "" {
		return Token{}, invalid(errors.New("no sub or client_id"))
	}
	return Token{Subject: idt.Subject, ClientID: c.ClientID, Scopes: strings.Fields(c.Scope)}, nil
}

func invalid(reason error) error { return fmt.Errorf("%w (%w)", ErrInvalidToken, reason) }

// checkType refuses everything but access tokens: an ID token is signed with
// the same keys and could carry the same audience.
func checkType(raw string) error {
	head, _, ok := strings.Cut(raw, ".")
	if !ok {
		return errors.New("not a JWT")
	}
	b, err := base64.RawURLEncoding.DecodeString(head)
	if err != nil {
		return errors.New("malformed header")
	}
	var h struct {
		Type string `json:"typ"`
	}
	if err := json.Unmarshal(b, &h); err != nil {
		return errors.New("malformed header")
	}
	if t := strings.ToLower(h.Type); t != "at+jwt" && t != "application/at+jwt" {
		return errors.New("typ is not at+jwt")
	}
	return nil
}

// load runs discovery once it succeeds, so Stockpot starts while Pocket ID
// is down.
func (v *Verifier) load(ctx context.Context) (*oidc.IDTokenVerifier, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.verifier != nil {
		return v.verifier, nil
	}
	if v.Issuer == "" {
		return nil, errors.New("sign-in is not configured")
	}
	if !v.failedAt.IsZero() && v.clock().Sub(v.failedAt) < retryDiscovery {
		return nil, errors.New("discovery failed a moment ago")
	}
	hc := v.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	// The caller hanging up must not count as Pocket ID being down.
	octx := oidc.ClientContext(context.WithoutCancel(ctx), hc)
	p, err := oidc.NewProvider(octx, v.Issuer)
	if err != nil {
		v.failedAt = v.clock()
		return nil, fmt.Errorf("discovery: %w", err)
	}
	var meta struct {
		JWKSURL string `json:"jwks_uri"`
	}
	if err := p.Claims(&meta); err != nil {
		v.failedAt = v.clock()
		return nil, fmt.Errorf("discovery: %w", err)
	}
	v.verifier = oidc.NewVerifier(v.Issuer, keySet{oidc.NewRemoteKeySet(octx, meta.JWKSURL)}, &oidc.Config{
		ClientID: v.Audience, SupportedSigningAlgs: signingAlgs, Now: v.clock,
	})
	return v.verifier, nil
}

type fetchKey struct{}

type fetchFailure struct{ err error }

// keySet tells a failed key download apart from a bad signature, which
// IDTokenVerifier reports as the same kind of error.
type keySet struct{ remote *oidc.RemoteKeySet }

func (k keySet) VerifySignature(ctx context.Context, jwt string) ([]byte, error) {
	payload, err := k.remote.VerifySignature(ctx, jwt)
	// RemoteKeySet wraps what went wrong with the download; a signature that
	// doesn't verify is a plain error.
	if err != nil && errors.Unwrap(err) != nil {
		if f, ok := ctx.Value(fetchKey{}).(*fetchFailure); ok {
			f.err = err
		}
	}
	return payload, err
}
