package alerts

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/settings"
)

// key gives user a static key made at created that lasts days.
func (e *env) key(t *testing.T, user, hh uuid.UUID, name, created string, days int) uuid.UUID {
	t.Helper()
	id := uuid.New()
	e.exec(t, `INSERT INTO api_access (id, kind, user_id, household_id, name, scopes, token_hash, created_at, expires_at)
		VALUES ($1, 'key', $2, $3, $4, '{list:add}', $7, $5::timestamptz, $5::timestamptz + make_interval(hours => $6 * 24))`,
		id, user, hh, name, created, days, id[:])
	return id
}

func (e *env) set(t *testing.T, flag *settings.Setting[bool], on bool) {
	t.Helper()
	if err := settings.SetValue(t.Context(), e.store, flag, on, nil); err != nil {
		t.Fatal(err)
	}
}

func (e *env) keyReminders(t *testing.T, user uuid.UUID) (out []Notification) {
	t.Helper()
	for _, n := range e.notifications(t, user) {
		if n.Kind == KindKeyExpiring {
			out = append(out, n)
		}
	}
	return out
}

func TestKeyExpiryReminder(t *testing.T) {
	e := newEnv(t)
	e.set(t, access.FlagPublicAPI, true)
	u, other := e.user(t, "Kim"), e.user(t, "Sam")
	hh := e.household(t, "Home", u, other)
	// Expires 2026-11-30T15:00:00Z.
	id := e.key(t, u, hh, "Siri", "2026-09-01T15:00:00Z", 90)
	e.run(t, "2026-11-16T14:59:59Z")
	if got := e.keyReminders(t, u); len(got) != 0 {
		t.Fatalf("too early: %+v", got)
	}
	for _, now := range []string{"2026-11-16T15:00:00Z", "2026-11-16T15:15:00Z", "2026-11-20T03:00:00Z", "2026-12-01T15:00:00Z"} {
		e.run(t, now)
	}
	got := e.keyReminders(t, u)
	if len(got) != 1 {
		t.Fatalf("%d reminders, want 1", len(got))
	}
	n := got[0]
	if n.Title != "“Siri” stops working on November 30" || n.HouseholdID != hh {
		t.Errorf("reminder %+v", n)
	}
	if want := fmt.Sprintf(`"accessId": %q`, id); !strings.Contains(string(n.Payload), want) {
		t.Errorf("payload %s, want %s", n.Payload, want)
	}
	if got := e.keyReminders(t, other); len(got) != 0 {
		t.Errorf("someone else was told: %+v", got)
	}

	// Pruning the inbox doesn't bring it back while the key still works.
	sweep := Sweepers(e.svc)[0].Sweep
	before, _ := time.Parse(time.RFC3339, "2026-11-25T00:00:00Z")
	if _, err := sweep(t.Context(), before); err != nil {
		t.Fatal(err)
	}
	if got := e.keyReminders(t, u); len(got) != 1 {
		t.Errorf("pruned while the key works")
	}
	if _, err := sweep(t.Context(), before.AddDate(0, 0, 7)); err != nil {
		t.Fatal(err)
	}
	if got := e.keyReminders(t, u); len(got) != 0 {
		t.Errorf("never pruned")
	}
}

func TestKeysWithoutReminder(t *testing.T) {
	e := newEnv(t)
	u, gone, off := e.user(t, "Kim"), e.user(t, "Left"), e.user(t, "Off")
	hh := e.household(t, "Home", u, off)
	e.exec(t, `UPDATE app_user SET status = 'disabled' WHERE id = $1`, off)
	const now = "2026-11-27T13:00:00Z"
	e.key(t, u, hh, "Short", "2026-11-20T13:00:00Z", 14)
	e.key(t, u, hh, "Expired", "2026-10-01T13:00:00Z", 30)
	e.key(t, u, hh, "Later", "2026-11-20T13:00:00Z", 90)
	e.key(t, gone, hh, "Not a member", "2026-11-01T13:00:00Z", 30)
	e.key(t, off, hh, "Disabled person", "2026-11-01T13:00:00Z", 30)
	ended := e.key(t, u, hh, "Revoked", "2026-11-01T13:00:00Z", 30)
	e.exec(t, `UPDATE api_access SET ended_at = now(), ended_by = user_id WHERE id = $1`, ended)
	e.set(t, access.FlagPublicAPI, true)
	e.run(t, now)
	for _, user := range []uuid.UUID{u, gone, off} {
		if got := e.keyReminders(t, user); len(got) != 0 {
			t.Errorf("reminded: %+v", got)
		}
	}

	// Nothing while keys are switched off; on again, it still comes.
	e.key(t, u, hh, "Siri", "2026-11-01T13:00:00Z", 30)
	for _, flag := range []*settings.Setting[bool]{access.FlagPublicAPI, access.FlagStaticKeys} {
		e.set(t, flag, false)
		e.run(t, now)
		if got := e.keyReminders(t, u); len(got) != 0 {
			t.Errorf("reminded while switched off: %+v", got)
		}
		e.set(t, flag, true)
	}
	// The digest settings of the person don't matter.
	if err := e.svc.SetPrefs(t.Context(), u, PrefsUpdate{DigestTime: ptr("23:45"), LowAlerts: ptr(false)}); err != nil {
		t.Fatal(err)
	}
	e.run(t, now)
	if got := e.keyReminders(t, u); len(got) != 1 {
		t.Errorf("%d reminders, want 1", len(got))
	}
}
