// Package pocketid signs people in with Pocket ID over OpenID Connect
// (authorization code + PKCE, confidential client) and mints Pocket ID
// signup tokens for invitees through its admin API.
package pocketid

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/a-jay98/stockpot/internal/identity"
)

// ProviderID names Pocket ID in identity_link and sessions.
const ProviderID = "pocketid"

// loginTTL bounds a sign-in round trip (passkey, maybe signing up first).
const loginTTL = 15 * time.Minute

// Config configures the OIDC client.
type Config struct {
	// Issuer is Pocket ID's origin, e.g. https://id.jamadi.me.
	Issuer       string
	ClientID     string
	ClientSecret string
	// RedirectURL is Stockpot's callback, registered in Pocket ID.
	RedirectURL string
	// HTTPClient talks to Pocket ID; nil uses a client with a timeout.
	HTTPClient *http.Client
}

// Provider is the Pocket ID sign-in provider. Discovery runs on first use
// (and again after a failure), so Stockpot starts while Pocket ID is down.
type Provider struct {
	cfg Config

	mu       sync.Mutex
	oauth    *oauth2.Config
	verifier *oidc.IDTokenVerifier
}

// New returns the provider. It doesn't contact Pocket ID.
func New(cfg Config) (*Provider, error) {
	if cfg.Issuer == "" || cfg.ClientID == "" || cfg.ClientSecret == "" || cfg.RedirectURL == "" {
		return nil, errors.New("pocketid: Issuer, ClientID, ClientSecret and RedirectURL are required")
	}
	cfg.Issuer = strings.TrimRight(cfg.Issuer, "/")
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	}
	return &Provider{cfg: cfg}, nil
}

// ID implements identity.Provider.
func (*Provider) ID() string { return ProviderID }

func (p *Provider) ctx(ctx context.Context) context.Context {
	return oidc.ClientContext(ctx, p.cfg.HTTPClient)
}

// load runs discovery once it succeeds.
func (p *Provider) load(ctx context.Context) (*oauth2.Config, *oidc.IDTokenVerifier, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.oauth != nil {
		return p.oauth, p.verifier, nil
	}
	disc, err := oidc.NewProvider(p.ctx(ctx), p.cfg.Issuer)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: discovery: %w", identity.ErrProviderUnavailable, err)
	}
	p.oauth = &oauth2.Config{
		ClientID:     p.cfg.ClientID,
		ClientSecret: p.cfg.ClientSecret,
		Endpoint:     disc.Endpoint(),
		RedirectURL:  p.cfg.RedirectURL,
		Scopes:       []string{oidc.ScopeOpenID, "profile", "groups"},
	}
	p.verifier = disc.Verifier(&oidc.Config{ClientID: p.cfg.ClientID})
	return p.oauth, p.verifier, nil
}

type loginState struct {
	Verifier string `json:"verifier"`
	Nonce    string `json:"nonce"`
}

// BeginLogin implements identity.Provider.
func (p *Provider) BeginLogin(ctx context.Context, in identity.LoginStart) (identity.Challenge, error) {
	oc, _, err := p.load(ctx)
	if err != nil {
		return identity.Challenge{}, err
	}
	st := loginState{Verifier: oauth2.GenerateVerifier(), Nonce: randomString()}
	raw, err := json.Marshal(st)
	if err != nil {
		return identity.Challenge{}, err
	}
	return identity.Challenge{
		RedirectURL: oc.AuthCodeURL(in.State, oauth2.S256ChallengeOption(st.Verifier), oidc.Nonce(st.Nonce)),
		State:       raw,
		TTL:         loginTTL,
	}, nil
}

// claims are the ID token claims Stockpot reads.
type claims struct {
	Name              string   `json:"name"`
	GivenName         string   `json:"given_name"`
	FamilyName        string   `json:"family_name"`
	PreferredUsername string   `json:"preferred_username"`
	Groups            []string `json:"groups"`
}

// FinishLogin implements identity.Provider.
func (p *Provider) FinishLogin(ctx context.Context, in identity.LoginFinish) (identity.Identity, error) {
	var st loginState
	if err := json.Unmarshal(in.State, &st); err != nil || st.Verifier == "" || st.Nonce == "" {
		return identity.Identity{}, identity.ErrCeremonyInvalid
	}
	if in.Code == "" {
		return identity.Identity{}, fmt.Errorf("%w: no code", identity.ErrCredentialInvalid)
	}
	oc, verifier, err := p.load(ctx)
	if err != nil {
		return identity.Identity{}, err
	}
	tok, err := oc.Exchange(p.ctx(ctx), in.Code, oauth2.VerifierOption(st.Verifier))
	if err != nil {
		var re *oauth2.RetrieveError
		if errors.As(err, &re) && re.Response != nil && re.Response.StatusCode < 500 {
			return identity.Identity{}, fmt.Errorf("%w: code exchange: %w", identity.ErrCredentialInvalid, err)
		}
		return identity.Identity{}, fmt.Errorf("%w: code exchange: %w", identity.ErrProviderUnavailable, err)
	}
	rawID, _ := tok.Extra("id_token").(string)
	if rawID == "" {
		return identity.Identity{}, fmt.Errorf("%w: no id_token", identity.ErrCredentialInvalid)
	}
	idt, err := verifier.Verify(p.ctx(ctx), rawID)
	if err != nil {
		return identity.Identity{}, fmt.Errorf("%w: id_token: %w", identity.ErrCredentialInvalid, err)
	}
	if idt.Nonce != st.Nonce {
		return identity.Identity{}, fmt.Errorf("%w: nonce mismatch", identity.ErrCredentialInvalid)
	}
	var c claims
	if err := idt.Claims(&c); err != nil {
		return identity.Identity{}, fmt.Errorf("%w: claims: %w", identity.ErrCredentialInvalid, err)
	}
	if idt.Subject == "" {
		return identity.Identity{}, fmt.Errorf("%w: no subject", identity.ErrCredentialInvalid)
	}
	return identity.Identity{Provider: ProviderID, Subject: idt.Subject, Name: displayName(c), Groups: c.Groups}, nil
}

// displayName picks the friendliest name the token carries, fitting
// app_user.display_name (1 to 80 characters).
func displayName(c claims) string {
	name := c.Name
	if strings.TrimSpace(name) == "" {
		name = c.GivenName + " " + c.FamilyName
	}
	if strings.TrimSpace(name) == "" {
		name = c.PreferredUsername
	}
	name = strings.Join(strings.Fields(name), " ")
	if name == "" {
		return "Friend"
	}
	if utf8.RuneCountInString(name) > 80 {
		name = string([]rune(name)[:80])
	}
	return name
}

func randomString() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
