package publicapi

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/reqctx"
)

// refusal is an error answer. Codes are stable: clients branch on them.
type refusal struct {
	status int
	code   string
	detail string
	say    string
	// scopes that would have been enough (insufficient_scope).
	scopes []string
}

const sayBroken = "Something went wrong in Stockpot. Try again in a minute."

var (
	badRequest       = refusal{status: http.StatusBadRequest, code: "bad_request", say: "Stockpot didn’t understand that request."}
	notFound         = refusal{status: http.StatusNotFound, code: "not_found", say: "Stockpot couldn’t find that."}
	methodNotAllowed = refusal{status: http.StatusMethodNotAllowed, code: "method_not_allowed", say: "Stockpot can’t do that."}
	tooLarge         = refusal{status: http.StatusRequestEntityTooLarge, code: "payload_too_large", say: "That was too much at once for Stockpot."}
	internal         = refusal{status: http.StatusInternalServerError, code: "internal", say: sayBroken}
)

var accessStatus = map[string]int{
	access.ErrOff.Code:                  http.StatusServiceUnavailable,
	access.ErrInvalidToken.Code:         http.StatusUnauthorized,
	access.ErrStaticKeysOff.Code:        http.StatusForbidden,
	access.ErrSignInUnavailable.Code:    http.StatusServiceUnavailable,
	access.ErrPersonRequired.Code:       http.StatusForbidden,
	access.ErrNoAccount.Code:            http.StatusForbidden,
	access.ErrAccountDisabled.Code:      http.StatusForbidden,
	access.ErrDisconnected.Code:         http.StatusForbidden,
	access.ErrHouseholdUnavailable.Code: http.StatusForbidden,
	access.ErrInsufficientScope.Code:    http.StatusForbidden,
	access.ErrRateLimited.Code:          http.StatusTooManyRequests,
}

// refusalFor maps an error the caller may see, or reports false for one
// whose cause belongs in the log only.
func refusalFor(err error) (refusal, bool) {
	var ae *access.Error
	if errors.As(err, &ae) {
		if status, ok := accessStatus[ae.Code]; ok {
			return refusal{status: status, code: ae.Code, detail: ae.Msg, say: ae.Say}, true
		}
	}
	if errors.Is(err, identity.ErrNotFound) {
		return notFound, true
	}
	var ve *identity.ValidationError
	if errors.As(err, &ve) {
		return refusal{status: http.StatusUnprocessableEntity, code: "invalid_value", detail: ve.Error(), say: badRequest.say}, true
	}
	return refusal{}, false
}

// write sends the refusal as application/problem+json.
func (f refusal) write(w http.ResponseWriter, r *http.Request) {
	p := Problem{Type: "about:blank", Title: http.StatusText(f.status), Status: f.status, Code: f.code}
	if f.detail != "" {
		p.Detail = &f.detail
	}
	if f.say != "" {
		p.Say = &f.say
	}
	if info := reqctx.From(r.Context()); info != nil && info.RequestID != "" {
		p.Instance = &info.RequestID
	}
	if len(f.scopes) > 0 {
		scopes := toScopes(f.scopes)
		p.RequiredScopes = &scopes
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(f.status)
	_ = json.NewEncoder(w).Encode(p)
}

// refuse answers err, which Authenticate returned, with the headers OAuth
// clients read (RFC 6750). sent says whether there was a credential at all.
func refuse(w http.ResponseWriter, r *http.Request, err error, sent bool) bool {
	f, ok := refusalFor(err)
	if !ok {
		return false
	}
	var ae *access.Error
	errors.As(err, &ae)
	switch {
	case f.status == http.StatusUnauthorized && sent:
		w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
	case f.status == http.StatusUnauthorized:
		w.Header().Set("WWW-Authenticate", "Bearer")
	case ae != nil && ae.RetryAfter > 0:
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(ae.RetryAfter.Seconds()))))
	}
	f.write(w, r)
	return true
}

// refuseScope answers a valid credential without any of the scopes needed.
func refuseScope(w http.ResponseWriter, r *http.Request, scopes []string) {
	f, _ := refusalFor(access.ErrInsufficientScope)
	f.scopes = scopes
	w.Header().Set("WWW-Authenticate", `Bearer error="insufficient_scope", scope="`+strings.Join(scopes, " ")+`"`)
	f.write(w, r)
}

func toScopes(in []string) []Scope {
	out := make([]Scope, len(in))
	for i, s := range in {
		out[i] = Scope(s)
	}
	return out
}
