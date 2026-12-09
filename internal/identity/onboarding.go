package identity

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/audit"
)

// Onboarding is what a user has seen of the welcome tour, the one-time tips
// and the What's new entries. The ids belong to the web registry; the server
// only stores them.
type Onboarding struct {
	// Seen maps a tour or tip id to the version the user saw.
	Seen map[string]int
	// WhatsNewSeen is the newest What's new id read ("" = none).
	WhatsNewSeen string
	// KnownUntil: tips added on or before this day (YYYY-MM-DD) are skipped.
	KnownUntil string
	// New is true when the user has no onboarding row yet.
	New bool
}

// OnboardingUpdate is a merge: seen versions only go up, the What's new
// mark only moves forward. ResetTips forgets every seen tip (not the tour).
type OnboardingUpdate struct {
	Seen         map[string]int
	WhatsNewSeen *string
	ResetTips    bool
}

const (
	maxOnboardingKeys    = 300
	maxOnboardingVersion = 1000
	tipPrefix            = "tip."
)

var onboardingID = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

// GetOnboarding returns the caller's onboarding state.
func (s *Service) GetOnboarding(ctx context.Context) (Onboarding, error) {
	p, err := requireActive(ctx)
	if err != nil {
		return Onboarding{}, err
	}
	return s.loadOnboarding(ctx, s.pool, p.UserID, false)
}

// UpdateOnboarding merges up into the caller's onboarding state.
func (s *Service) UpdateOnboarding(ctx context.Context, up OnboardingUpdate) (Onboarding, error) {
	p, err := requireActive(ctx)
	if err != nil {
		return Onboarding{}, err
	}
	for k, v := range up.Seen {
		if !onboardingID.MatchString(k) || v < 0 || v > maxOnboardingVersion {
			return Onboarding{}, &ValidationError{Field: "seen", Msg: fmt.Sprintf("bad id or version: %q", k)}
		}
	}
	if up.WhatsNewSeen != nil && *up.WhatsNewSeen != "" && !onboardingID.MatchString(*up.WhatsNewSeen) {
		return Onboarding{}, &ValidationError{Field: "whatsNewSeen", Msg: "bad id"}
	}
	var out Onboarding
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO user_onboarding (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, p.UserID); err != nil {
			return err
		}
		cur, err := s.loadOnboarding(ctx, tx, p.UserID, true)
		if err != nil {
			return err
		}
		if up.ResetTips {
			for k := range cur.Seen {
				if strings.HasPrefix(k, tipPrefix) {
					delete(cur.Seen, k)
				}
			}
		}
		for k, v := range up.Seen {
			if v > cur.Seen[k] {
				cur.Seen[k] = v
			}
		}
		if len(cur.Seen) > maxOnboardingKeys {
			return &ValidationError{Field: "seen", Msg: "too many ids"}
		}
		if up.WhatsNewSeen != nil && *up.WhatsNewSeen > cur.WhatsNewSeen {
			cur.WhatsNewSeen = *up.WhatsNewSeen
		}
		seen, err := json.Marshal(cur.Seen)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE user_onboarding SET seen = $2, whats_new_seen = $3, updated_at = $4 WHERE user_id = $1`,
			p.UserID, seen, cur.WhatsNewSeen, s.now())
		cur.New = false
		out = cur
		return err
	})
	return out, err
}

// AdminResetOnboarding forgets everything a user has seen, so their next
// visit is a new user's: the tour, every tip, no old What's new.
func (s *Service) AdminResetOnboarding(ctx context.Context, user uuid.UUID) error {
	if _, err := requireAdmin(ctx); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM app_user WHERE id = $1)`, user).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return ErrNotFound
		}
		if _, err := tx.Exec(ctx, `DELETE FROM user_onboarding WHERE user_id = $1`, user); err != nil {
			return err
		}
		return audit.Record(ctx, tx, "user.onboarding.reset", audit.UserTarget(user), nil, nil)
	})
}

type querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s *Service) loadOnboarding(ctx context.Context, q querier, user uuid.UUID, lock bool) (Onboarding, error) {
	sql := `SELECT seen, whats_new_seen, known_until FROM user_onboarding WHERE user_id = $1`
	if lock {
		sql += ` FOR UPDATE`
	}
	var (
		raw []byte
		o   Onboarding
	)
	err := q.QueryRow(ctx, sql, user).Scan(&raw, &o.WhatsNewSeen, &o.KnownUntil)
	if errors.Is(err, pgx.ErrNoRows) {
		return Onboarding{Seen: map[string]int{}, New: true}, nil
	}
	if err != nil {
		return Onboarding{}, err
	}
	o.Seen = map[string]int{}
	if err := json.Unmarshal(raw, &o.Seen); err != nil {
		return Onboarding{}, err
	}
	return o, nil
}
