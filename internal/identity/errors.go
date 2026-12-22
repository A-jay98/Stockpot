package identity

// Error is a failure the client may see. Code is stable; the HTTP layer maps
// it to a status.
type Error struct {
	Code string
	Msg  string
}

func (e *Error) Error() string { return e.Msg }

// Errors returned by the service.
var (
	ErrUnauthenticated     = &Error{"unauthenticated", "Sign in to continue."}
	ErrForbidden           = &Error{"forbidden", "You don't have access to this."}
	ErrNotFound            = &Error{"not_found", "Not found."}
	ErrSignInNotConfigured = &Error{"signin_not_configured", "Sign-in isn't set up on the server yet."}
	ErrProviderUnavailable = &Error{"idp_unavailable", "Pocket ID can't be reached right now. Try again in a minute."}
	ErrCeremonyInvalid     = &Error{"ceremony_expired", "That sign-in attempt expired or started in another browser. Try again."}
	ErrCredentialInvalid   = &Error{"signin_rejected", "That sign-in wasn't accepted. Try again."}
	ErrNotInGroup          = &Error{"not_in_group", "Your Pocket ID account doesn't have access to Stockpot yet. Ask your Stockpot admin to add you to Stockpot in Pocket ID."}
	ErrAccountDisabled     = &Error{"account_disabled", "This account is disabled."}
	ErrInviteInvalid       = &Error{"invite_invalid", "This invite is invalid, used or expired."}
	ErrSignupNotConfigured = &Error{"signup_not_configured", "New accounts can't be made from invites on this server yet. Ask whoever invited you to set you up in Pocket ID."}
	ErrLastAdmin           = &Error{"last_admin", "At least one active admin must remain."}
	ErrUserLinked          = &Error{"user_linked", "This person already signs in with Pocket ID."}
	ErrNoHousehold         = &Error{"no_household", "You aren't in a household yet."}
	ErrHasFamily           = &Error{"has_family", "You're already in a family."}
	ErrAlreadyMember       = &Error{"already_member", "You're already in this household."}
	ErrHouseholdFull       = &Error{"household_full", "This family is full. Remove someone or revoke a pending invite first."}
	ErrOwnHousehold        = &Error{"own_household", "You can't pause a family you're in."}
	ErrHouseholdDisabled   = &Error{"household_disabled", "This family is paused. Ask the admin to turn it back on."}
)

// ValidationError is a bad input field.
type ValidationError struct {
	Field string
	Msg   string
}

func (e *ValidationError) Error() string { return e.Field + ": " + e.Msg }
