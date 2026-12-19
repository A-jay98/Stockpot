package pocketid

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/a-jay98/stockpot/internal/identity"
)

// SignupClient mints Pocket ID signup tokens with an API key that needs
// only the "signup links" permission (users:invite): create and delete.
type SignupClient struct {
	issuer string
	apiKey string
	http   *http.Client
}

// NewSignupClient returns a client for Pocket ID at issuer.
func NewSignupClient(issuer, apiKey string, hc *http.Client) (*SignupClient, error) {
	if issuer == "" || apiKey == "" {
		return nil, errors.New("pocketid: issuer and API key are required")
	}
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	return &SignupClient{issuer: strings.TrimRight(issuer, "/"), apiKey: apiKey, http: hc}, nil
}

type signupTokenCreate struct {
	TTL          int64    `json:"ttl"` // seconds
	UsageLimit   int      `json:"usageLimit"`
	UserGroupIDs []string `json:"userGroupIds"`
}

type signupTokenResp struct {
	ID        string    `json:"id"`
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// CreateSignupToken implements identity.SignupTokens.
func (c *SignupClient) CreateSignupToken(ctx context.Context, ttl time.Duration, groupIDs []string) (identity.SignupToken, error) {
	body, err := json.Marshal(signupTokenCreate{TTL: int64(ttl / time.Second), UsageLimit: 1, UserGroupIDs: groupIDs})
	if err != nil {
		return identity.SignupToken{}, err
	}
	res, err := c.do(ctx, http.MethodPost, "/api/admin/signup-tokens", body)
	if err != nil {
		return identity.SignupToken{}, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusCreated && res.StatusCode != http.StatusOK {
		return identity.SignupToken{}, statusError("create signup token", res)
	}
	var out signupTokenResp
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&out); err != nil {
		return identity.SignupToken{}, fmt.Errorf("%w: create signup token: %w", identity.ErrProviderUnavailable, err)
	}
	if out.ID == "" || out.Token == "" {
		return identity.SignupToken{}, fmt.Errorf("%w: create signup token: empty token", identity.ErrProviderUnavailable)
	}
	return identity.SignupToken{
		ID:        out.ID,
		URL:       c.issuer + "/st/" + url.PathEscape(out.Token),
		ExpiresAt: out.ExpiresAt,
	}, nil
}

// DeleteSignupToken implements identity.SignupTokens.
func (c *SignupClient) DeleteSignupToken(ctx context.Context, id string) error {
	res, err := c.do(ctx, http.MethodDelete, "/api/admin/signup-tokens/"+url.PathEscape(id), nil)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
	if res.StatusCode == http.StatusNoContent || res.StatusCode == http.StatusOK || res.StatusCode == http.StatusNotFound {
		return nil
	}
	return statusError("delete signup token", res)
}

func (c *SignupClient) do(ctx context.Context, method, path string, body []byte) (*http.Response, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.issuer+path, rd)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-API-Key", c.apiKey)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", identity.ErrProviderUnavailable, err)
	}
	return res, nil
}

// statusError reports a refused call. The body is Pocket ID's error message
// (never a secret), kept short for the log.
func statusError(what string, res *http.Response) error {
	msg, _ := io.ReadAll(io.LimitReader(res.Body, 512))
	return fmt.Errorf("%w: %s: Pocket ID answered %d: %s", identity.ErrProviderUnavailable, what, res.StatusCode, strings.TrimSpace(string(msg)))
}
