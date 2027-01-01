package httpapi

import (
	"net/http"
	"slices"
	"testing"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/settings"
)

// setAccess turns the public API on or off.
func (e *env) setAccess(on bool) {
	e.t.Helper()
	if err := settings.SetValue(e.t.Context(), e.store, access.FlagPublicAPI, on, nil); err != nil {
		e.t.Fatal(err)
	}
}

func TestManageAPIAccess(t *testing.T) {
	e := newEnv(t)
	admin, me := e.setupAdmin()
	if !me.PublicApi {
		t.Error("the public API is off by default")
	}
	e.setAccess(false)
	if admin.me().PublicApi {
		t.Error("Me.publicApi doesn't follow the flag")
	}
	hh := *me.ActiveHouseholdId
	body := map[string]any{"name": "Script", "scopes": []string{"list:read"}, "householdId": hh, "expiresInDays": 90}
	admin.fail(http.MethodPost, "/v1/me/api-keys", body, http.StatusServiceUnavailable, "api_off")
	e.setAccess(true)
	if !admin.me().PublicApi {
		t.Error("Me.publicApi doesn't follow the flag")
	}

	rec := admin.do(http.MethodPost, "/v1/me/api-keys", body)
	if rec.Code != http.StatusCreated || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("create = %d %v", rec.Code, rec.Header())
	}
	var made ApiKeyCreated
	admin.ok(http.MethodPost, "/v1/me/api-keys", body, &made)
	for _, days := range []int{0, 366} {
		bad := map[string]any{"name": "Script", "scopes": []string{"list:read"}, "householdId": hh, "expiresInDays": days}
		admin.fail(http.MethodPost, "/v1/me/api-keys", bad, http.StatusBadRequest, CodeBadRequest)
	}

	path := "/v1/me/api-access/" + made.Access.Id.String()
	var got ApiAccess
	admin.ok(http.MethodPatch, path, map[string]any{"name": "Hallway"}, &got)
	if got.Name != "Hallway" || got.UserId != nil {
		t.Errorf("renamed = %+v", got)
	}
	admin.fail(http.MethodPatch, path, map[string]any{"householdId": hh}, http.StatusUnprocessableEntity, CodeInvalidValue)
	admin.fail(http.MethodPost, path+"/allow", nil, http.StatusConflict, "key_revoked")

	var list ApiAccessOverview
	admin.ok(http.MethodGet, "/v1/me/api-access", nil, &list)
	if len(list.Items) != 2 || !list.PublicApi || !list.StaticKeys || list.ApiUrl != identityOrigin+"/api/public/v1" ||
		list.DevicePage == nil || *list.DevicePage != e.idp.Issuer+"/device" || list.ScriptClientId != nil {
		t.Errorf("overview = %+v", list)
	}

	// Someone else sees and ends nothing of it; an admin sees everyone's.
	sam, _ := e.joined("Sam", e.invite(admin, "member").Code)
	sam.fail(http.MethodPost, path+"/end", nil, http.StatusNotFound, CodeNotFound)
	for _, p := range []string{"", "/" + made.Access.Id.String() + "/end"} {
		m := http.MethodGet
		if p != "" {
			m = http.MethodPost
		}
		sam.fail(m, "/v1/admin/api-access"+p, nil, http.StatusForbidden, CodeForbidden)
	}
	var sams ApiKeyCreated
	sam.ok(http.MethodPost, "/v1/me/api-keys", body, &sams)
	admin.ok(http.MethodGet, "/v1/admin/api-access", nil, &list)
	if i := slices.IndexFunc(list.Items, func(a ApiAccess) bool { return a.Id == sams.Access.Id }); i < 0 || len(list.Items) != 3 || *list.Items[i].UserName != "Sam" {
		t.Errorf("admin list = %+v", list.Items)
	}
	admin.ok(http.MethodPost, "/v1/admin/api-access/"+sams.Access.Id.String()+"/end", nil, &got)
	if got.EndedAt == nil || got.CanAllow {
		t.Errorf("revoked = %+v", got)
	}
	sam.ok(http.MethodGet, "/v1/me/api-access", nil, &list)
	if len(list.Items) != 0 {
		t.Errorf("Sam still sees %+v", list.Items)
	}
}
