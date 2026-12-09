package httpapi

import (
	"net/http"
	"testing"
)

func TestOnboarding(t *testing.T) {
	e := newEnv(t)
	admin, me := e.setupAdmin()

	var o Onboarding
	admin.ok(http.MethodGet, "/v1/me/onboarding", nil, &o)
	if !o.New || len(o.Seen) != 0 || o.WhatsNewSeen != "" || o.KnownUntil != "" {
		t.Fatalf("new user: %+v", o)
	}

	// A merge: versions only go up, the What's new mark only moves forward.
	admin.ok(http.MethodPatch, "/v1/me/onboarding", map[string]any{
		"seen": map[string]int{"welcome": 2, "tip.shopping.scan": 1}, "whatsNewSeen": "2026-12-09-tour",
	}, &o)
	admin.ok(http.MethodPatch, "/v1/me/onboarding", map[string]any{
		"seen": map[string]int{"welcome": 1, "tip.recipes.import": 1}, "whatsNewSeen": "2026-12-01-old",
	}, &o)
	if o.New || o.Seen["welcome"] != 2 || o.Seen["tip.shopping.scan"] != 1 || o.Seen["tip.recipes.import"] != 1 || o.WhatsNewSeen != "2026-12-09-tour" {
		t.Fatalf("after merge: %+v", o)
	}

	// Reset tips keeps the tour.
	o = Onboarding{} // decoding into a filled map would merge
	admin.ok(http.MethodPatch, "/v1/me/onboarding", map[string]any{"resetTips": true}, &o)
	if len(o.Seen) != 1 || o.Seen["welcome"] != 2 {
		t.Fatalf("after resetTips: %+v", o)
	}

	admin.fail(http.MethodPatch, "/v1/me/onboarding", map[string]any{"seen": map[string]int{"Bad Id": 1}}, http.StatusUnprocessableEntity, "invalid_value")

	// Admin reset: the user is new again.
	admin.ok(http.MethodDelete, "/v1/admin/users/"+me.User.Id.String()+"/onboarding", nil, nil)
	o = Onboarding{}
	admin.ok(http.MethodGet, "/v1/me/onboarding", nil, &o)
	if !o.New || len(o.Seen) != 0 {
		t.Fatalf("after admin reset: %+v", o)
	}
	if e.auditCount("user.onboarding.reset") != 1 {
		t.Fatal("reset not audited")
	}
	admin.fail(http.MethodDelete, "/v1/admin/users/00000000-0000-0000-0000-000000000001/onboarding", nil, http.StatusNotFound, "not_found")
}
