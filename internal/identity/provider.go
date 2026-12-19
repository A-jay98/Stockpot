// Package identity owns users, households, memberships, invites, sessions
// and the authorization policy. Sign-in is delegated to a Provider (Pocket
// ID over OIDC today), which turns a redirect round trip into a verified
// (provider, subject) that identity_link maps to a user.
package identity

import (
	"context"
	"time"
)

// Provider verifies a sign-in at an external identity provider. Providers
// are stateless between Begin and Finish: the core keeps Challenge.State
// server-side (auth_ceremony) and hands it back exactly once.
type Provider interface {
	ID() string // "pocketid"
	// BeginLogin returns where to send the browser. in.State goes back to
	// the callback unchanged (it names the ceremony).
	BeginLogin(ctx context.Context, in LoginStart) (Challenge, error)
	// FinishLogin redeems the callback's code. It returns ErrCredentialInvalid
	// for anything the provider or its tokens reject, ErrProviderUnavailable
	// when the provider can't be reached.
	FinishLogin(ctx context.Context, in LoginFinish) (Identity, error)
}

// LoginStart parameterises a sign-in.
type LoginStart struct {
	// State is echoed back to the callback.
	State string
}

// Challenge is a started sign-in.
type Challenge struct {
	// RedirectURL is where the browser goes to sign in.
	RedirectURL string
	// State stays on the server until Finish (PKCE verifier, nonce).
	State []byte
	// TTL bounds how long the sign-in may take.
	TTL time.Duration
}

// LoginFinish carries the provider's answer from the callback.
type LoginFinish struct {
	State []byte
	Code  string
}

// Identity is a verified (provider, subject) with the profile the provider
// vouches for.
type Identity struct {
	Provider string
	Subject  string
	// Name is the person's display name at the provider.
	Name string
	// Groups are the provider's group names for the person.
	Groups []string
}

// SignupTokens mints one-use signup links at the identity provider, so an
// invitee without an account can make one (Pocket ID's signup tokens).
type SignupTokens interface {
	// CreateSignupToken returns a one-use token valid for ttl that puts the
	// new account in groupIDs, and the link that redeems it.
	CreateSignupToken(ctx context.Context, ttl time.Duration, groupIDs []string) (SignupToken, error)
	// DeleteSignupToken removes a token; an unknown id is not an error.
	DeleteSignupToken(ctx context.Context, id string) error
}

// SignupToken is a minted signup link.
type SignupToken struct {
	ID        string
	URL       string
	ExpiresAt time.Time
}
