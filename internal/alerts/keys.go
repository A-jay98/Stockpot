package alerts

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/a-jay98/stockpot/internal/access"
)

// KindKeyExpiring is the kind of the reminder that a static key runs out.
const KindKeyExpiring = "api_key_expiring"

// keyNotice is how long before its end a key's owner hears about it. Keys
// made for no longer than this get no reminder.
const keyNotice = 14 * 24 * time.Hour

type keyPayload struct {
	AccessID  uuid.UUID `json:"accessId"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// remindKeys tells owners once that a static key of theirs expires soon. It
// does not depend on the digest or its settings. Keys that don't work anyway
// (switched off, or their household is gone) are left alone.
func (s *Service) remindKeys(ctx context.Context, now time.Time) error {
	if !access.FlagPublicAPI.Get(s.d.Settings) || !access.FlagStaticKeys.Get(s.d.Settings) {
		return nil
	}
	rows, err := s.d.Pool.Query(ctx, `
		SELECT a.id, a.user_id, a.household_id, a.name, a.expires_at
		FROM api_access a
		JOIN app_user u ON u.id = a.user_id AND u.status = 'active'
		JOIN membership m ON m.user_id = a.user_id AND m.household_id = a.household_id
		WHERE a.kind = 'key' AND a.ended_at IS NULL AND a.expires_at > $1 AND a.expires_at <= $2
		  AND a.expires_at - a.created_at > $3
		  AND NOT EXISTS (SELECT 1 FROM notification n WHERE n.user_id = a.user_id AND n.dedupe_key = 'api_key:' || a.id)`,
		now, now.Add(keyNotice), keyNotice)
	if err != nil {
		return err
	}
	type key struct {
		ID, User, Household uuid.UUID
		Name                string
		ExpiresAt           time.Time
	}
	keys, err := pgx.CollectRows(rows, pgx.RowToStructByPos[key])
	if err != nil {
		return err
	}
	for _, k := range keys {
		_, err := s.d.Pool.Exec(ctx, `
			INSERT INTO notification (user_id, household_id, kind, title, body, payload, dedupe_key, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			ON CONFLICT (user_id, dedupe_key) DO NOTHING`,
			k.User, k.Household, KindKeyExpiring,
			"“"+k.Name+"” stops working on "+k.ExpiresAt.In(location()).Format("January 2"),
			"Its static key expires then. Make a new one in Connected apps before that.",
			keyPayload{k.ID, k.ExpiresAt}, "api_key:"+k.ID.String(), now)
		if err != nil {
			return err
		}
	}
	return nil
}
