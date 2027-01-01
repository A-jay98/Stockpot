package access

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/go-jose/go-jose/v4"
)

// keySet is Pocket ID's published signing keys. go-oidc's own remote set
// downloads them again for every token it can't verify; anyone can make up
// such tokens, so this one asks at most once per askAgain.
type keySet struct {
	url    string
	client *http.Client
	now    func() time.Time

	fetch sync.Mutex // held while downloading

	mu      sync.RWMutex // guards the rest
	keys    []jose.JSONWebKey
	askedAt time.Time
	err     error // of the last download
}

// unavailableKey carries a *error that VerifySignature sets when the keys
// couldn't be had; IDTokenVerifier reports that like a bad signature.
type unavailableKey struct{}

// VerifySignature implements oidc.KeySet.
func (k *keySet) VerifySignature(ctx context.Context, jwt string) ([]byte, error) {
	algs := make([]jose.SignatureAlgorithm, len(signingAlgs))
	for i, a := range signingAlgs {
		algs[i] = jose.SignatureAlgorithm(a)
	}
	jws, err := jose.ParseSignedCompact(jwt, algs)
	if err != nil {
		return nil, err
	}
	kid := jws.Signatures[0].Header.KeyID
	key, ok := k.find(kid)
	if !ok {
		// Perhaps a new key.
		if err := k.refresh(ctx); err != nil {
			if out, ok := ctx.Value(unavailableKey{}).(*error); ok {
				*out = err
			}
			return nil, err
		}
		if key, ok = k.find(kid); !ok {
			return nil, errors.New("signed with an unknown key")
		}
	}
	return jws.Verify(&key)
}

func (k *keySet) find(kid string) (jose.JSONWebKey, bool) {
	k.mu.RLock()
	defer k.mu.RUnlock()
	for _, key := range k.keys {
		if key.KeyID == kid && kid != "" {
			return key, true
		}
	}
	return jose.JSONWebKey{}, false
}

// refresh downloads the keys unless that was just tried; then it answers
// what the last try did.
func (k *keySet) refresh(ctx context.Context) error {
	k.fetch.Lock()
	defer k.fetch.Unlock()
	k.mu.RLock()
	recent, last := !k.askedAt.IsZero() && k.now().Sub(k.askedAt) < askAgain, k.err
	k.mu.RUnlock()
	if recent {
		return last
	}
	// The caller hanging up must not count as Pocket ID being down.
	keys, err := k.download(context.WithoutCancel(ctx))
	k.mu.Lock()
	defer k.mu.Unlock()
	k.askedAt, k.err = k.now(), err
	if err == nil {
		k.keys = keys
	}
	return err
}

func (k *keySet) download(ctx context.Context) ([]jose.JSONWebKey, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, k.url, nil)
	if err != nil {
		return nil, err
	}
	res, err := k.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("signing keys: %w", err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("signing keys: status %d", res.StatusCode)
	}
	var set struct {
		Keys []json.RawMessage `json:"keys"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&set); err != nil {
		return nil, fmt.Errorf("signing keys: %w", err)
	}
	var keys []jose.JSONWebKey
	for _, raw := range set.Keys {
		var key jose.JSONWebKey
		// A kind of key this library doesn't know must not hide the others.
		if json.Unmarshal(raw, &key) == nil && key.IsPublic() && key.Use != "enc" {
			keys = append(keys, key)
		}
	}
	return keys, nil
}
