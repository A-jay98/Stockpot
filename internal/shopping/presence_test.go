package shopping_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

func (e *env) shared(t *testing.T, trip uuid.UUID) bool {
	t.Helper()
	var on bool
	if err := e.pool.QueryRow(t.Context(), `SELECT shared FROM shopping_trip WHERE id = $1`, trip).Scan(&on); err != nil {
		t.Fatal(err)
	}
	return on
}

func TestPresenceIsOptInAndFollowsTheOpenTrip(t *testing.T) {
	e := newEnv(t)
	// Not a member: nothing to opt in to.
	if r := e.do(t, "shopping.presence.set", map[string]any{"share": true}); r.Status != commands.StatusRejected {
		t.Fatalf("non-member: %+v", r)
	}
	user := identity.PrincipalFrom(e.ctx).UserID
	if _, err := e.pool.Exec(t.Context(), `INSERT INTO app_user (id, display_name, status) VALUES ($1, 'Sam', 'active')`, user); err != nil {
		t.Fatal(err)
	}
	if _, err := e.pool.Exec(t.Context(), `INSERT INTO membership (user_id, household_id, role) VALUES ($1, $2, 'member')`, user, e.hh); err != nil {
		t.Fatal(err)
	}

	first := uuid.New()
	e.mustDo(t, "shopping.trip.start", map[string]any{"id": first, "listId": e.list})
	if e.shared(t, first) {
		t.Fatal("off by default: the trip must not be shared")
	}
	// Turning it on shares the open trip right away, and the next ones.
	e.mustDo(t, "shopping.presence.set", map[string]any{"share": true})
	if !e.shared(t, first) {
		t.Fatal("open trip not shared after opting in")
	}
	e.mustDo(t, "shopping.trip.finish", map[string]any{"id": first})
	second := uuid.New()
	e.mustDo(t, "shopping.trip.start", map[string]any{"id": second, "listId": e.list})
	if !e.shared(t, second) {
		t.Fatal("new trip should take the opt-in")
	}
	// Off hides the open trip; a finished one keeps what it was.
	e.mustDo(t, "shopping.presence.set", map[string]any{"share": false})
	if e.shared(t, second) || !e.shared(t, first) {
		t.Fatalf("after opting out: open %v, finished %v", e.shared(t, second), e.shared(t, first))
	}
}
