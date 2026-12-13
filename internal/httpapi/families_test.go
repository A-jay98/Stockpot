package httpapi

import (
	"net/http"
	"testing"

	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/settings"
)

func TestFamilyAccounts(t *testing.T) {
	e := newEnv(t)
	admin, adminMe := e.setupAdmin()
	home := *adminMe.ActiveHouseholdId

	// An admin invites a friend to start their own family.
	var fam InviteCreated
	admin.ok(http.MethodPost, "/v1/invites", map[string]any{"kind": "family", "role": "owner", "note": "Ben"}, &fam)
	if fam.Invite.Kind != InviteKindFamily || fam.Invite.HouseholdId != nil || fam.Invite.HouseholdName != "" {
		t.Fatalf("family invite %+v", fam.Invite)
	}
	admin.fail(http.MethodPost, "/v1/invites", map[string]any{"kind": "family", "role": "owner", "householdId": home}, http.StatusUnprocessableEntity, "invalid_value")
	var all []Invite
	admin.ok(http.MethodGet, "/v1/invites?all=true", nil, &all)
	if len(all) != 1 || all[0].Kind != InviteKindFamily {
		t.Fatalf("all invites %+v", all)
	}

	ben := e.client()
	var info InviteInfo
	ben.ok(http.MethodPost, "/v1/invites/inspect", map[string]any{"code": fam.Code}, &info)
	if info.Kind != InviteKindFamily || info.Role != HouseholdRoleOwner {
		t.Fatalf("info %+v", info)
	}
	ben.fail(http.MethodPost, "/v1/invites/accept/begin", map[string]any{"code": fam.Code, "displayName": "Ben"}, http.StatusUnprocessableEntity, "invalid_value")
	// Active at once (the admin vouched), owner of a new household.
	me := ben.enroll("/v1/invites/accept/begin", map[string]any{"code": fam.Code, "displayName": "Ben", "familyName": "Ben's place"}, "/v1/invites/accept/finish")
	if me.User.Status != UserStatusActive || len(me.Households) != 1 || me.Households[0].Name != "Ben's place" ||
		me.Households[0].Role != HouseholdRoleOwner || *me.ActiveHouseholdId == home || me.MaxPeople != 5 {
		t.Fatalf("family owner %+v", me)
	}
	bens := *me.ActiveHouseholdId
	// Owners can't make family invites.
	ben.fail(http.MethodPost, "/v1/invites", map[string]any{"kind": "family", "role": "owner"}, http.StatusForbidden, "forbidden")

	// The cap counts people and pending invites.
	if err := settings.SetValue(t.Context(), e.store, identity.MaxPeople, 3, nil); err != nil {
		t.Fatal(err)
	}
	a, b := e.invite(ben, "member"), e.invite(ben, "member")
	ben.fail(http.MethodPost, "/v1/invites", map[string]any{"role": "member"}, http.StatusConflict, "household_full")
	ben.ok(http.MethodDelete, "/v1/invites/"+b.Invite.Id.String(), nil, nil)
	b = e.invite(ben, "member")
	ana := e.client()
	anaMe := ana.enroll("/v1/invites/accept/begin", map[string]any{"code": a.Code, "displayName": "Ana"}, "/v1/invites/accept/finish")
	if anaMe.User.Status != UserStatusPending {
		t.Fatalf("member invite skipped approval: %+v", anaMe.User)
	}
	e.client().enroll("/v1/invites/accept/begin", map[string]any{"code": b.Code, "displayName": "Bo"}, "/v1/invites/accept/finish")
	// Admins may go past it.
	var extra InviteCreated
	admin.ok(http.MethodPost, "/v1/invites", map[string]any{"role": "member", "householdId": bens}, &extra)
	ben.fail(http.MethodPost, "/v1/invites", map[string]any{"role": "member"}, http.StatusConflict, "household_full")

	var fams []AdminFamily
	admin.ok(http.MethodGet, "/v1/admin/families", nil, &fams)
	if len(fams) != 2 {
		t.Fatalf("families %+v", fams)
	}
	var bf AdminFamily
	for _, f := range fams {
		if f.Id == bens {
			bf = f
		}
	}
	if bf.Name != "Ben's place" || len(bf.Members) != 3 || bf.Members[0].DisplayName != "Ben" || bf.PendingInvites != 1 ||
		bf.LastActiveAt == nil || bf.Disabled {
		t.Fatalf("Ben's family %+v", bf)
	}

	// Pausing locks the family out; its data stays.
	admin.fail(http.MethodPatch, "/v1/admin/families/"+home.String(), map[string]any{"disabled": true}, http.StatusConflict, "own_household")
	admin.ok(http.MethodPatch, "/v1/admin/families/"+bens.String(), map[string]any{"disabled": true}, nil)
	me = Me{}
	ben.ok(http.MethodGet, "/v1/me", nil, &me)
	if me.ActiveHouseholdId != nil || !me.Households[0].Disabled {
		t.Fatalf("paused family still active: %+v", me)
	}
	ben.fail(http.MethodGet, "/v1/household/members", nil, http.StatusConflict, "no_household")
	ben.fail(http.MethodPost, "/v1/invites", map[string]any{"role": "member"}, http.StatusForbidden, "forbidden")
	ben.fail(http.MethodPut, "/v1/me/household", map[string]any{"householdId": bens}, http.StatusForbidden, "household_disabled")

	admin.ok(http.MethodPatch, "/v1/admin/families/"+bens.String(), map[string]any{"disabled": false}, nil)
	ben.ok(http.MethodGet, "/v1/me", nil, &me)
	if me.ActiveHouseholdId == nil || *me.ActiveHouseholdId != bens {
		t.Fatalf("resumed family not active: %+v", me)
	}
	ben.ok(http.MethodGet, "/v1/household/members", nil, nil)

	// A signed-in user can take a family invite too: a second household.
	admin.ok(http.MethodPost, "/v1/invites", map[string]any{"kind": "family", "role": "owner"}, &fam)
	ben.fail(http.MethodPost, "/v1/invites/join", map[string]any{"code": fam.Code}, http.StatusUnprocessableEntity, "invalid_value")
	ben.ok(http.MethodPost, "/v1/invites/join", map[string]any{"code": fam.Code, "familyName": "Cottage"}, &me)
	if len(me.Households) != 2 || *me.ActiveHouseholdId == bens {
		t.Fatalf("after family join %+v", me)
	}
	for action, want := range map[string]int{"household.create": 2, "household.disable": 1, "household.enable": 1} {
		if got := e.auditCount(action); got != want {
			t.Errorf("audit %s: %d rows, want %d", action, got, want)
		}
	}
}
