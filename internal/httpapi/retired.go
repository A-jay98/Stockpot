package httpapi

import (
	"net/http"
	"strings"
)

// CodeAppOutdated answers a call to an endpoint a past release removed.
const CodeAppOutdated = "app_outdated"

// The service worker keeps serving the previous web app until the user
// accepts the update prompt, so an open or installed copy can still call
// endpoints that are gone. Answering them with a reload hint (the old app
// shows a problem's detail) beats a bare 404 the user can't act on.
const appOutdatedDetail = "Stockpot was updated and this screen is from the old version. " +
	"Close Stockpot completely and open it again (or reload the page), then try again."

// isRetired matches the paths the Pocket ID release removed (passkeys,
// first-admin setup, invite sign-up, name editing, approvals). Keep them for a
// release or two after removal.
func isRetired(r *http.Request) bool {
	p := r.URL.Path
	under := func(prefix string) bool { return p == prefix || strings.HasPrefix(p, prefix+"/") }
	switch {
	case p == "/api/v1/auth/login/begin", p == "/api/v1/auth/login/finish",
		p == "/api/v1/invites/accept/begin", p == "/api/v1/invites/accept/finish",
		under("/api/v1/setup"), under("/api/v1/me/passkeys"):
		return true
	case r.Method == http.MethodPatch && p == "/api/v1/me":
		return true
	case strings.HasPrefix(p, "/api/v1/admin/users/") &&
		(strings.HasSuffix(p, "/approve") || strings.HasSuffix(p, "/reject")):
		return true
	}
	return false
}

// answerRetired sends calls to retired endpoints a 410 with a reload hint.
func answerRetired(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isRetired(r) {
			writeProblem(w, r, http.StatusGone, CodeAppOutdated, appOutdatedDetail)
			return
		}
		next.ServeHTTP(w, r)
	})
}
