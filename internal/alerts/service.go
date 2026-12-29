package alerts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/settings"
)

// ErrInvalid means a preference value is not acceptable.
var ErrInvalid = errors.New("invalid value")

// Deps are the service's dependencies.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	// Now may be replaced in tests.
	Now func() time.Time
}

// Service owns notifications and preferences.
type Service struct{ d Deps }

// NewService returns a service.
func NewService(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{d: d}
}

// --- inbox ---

// Notification is an inbox entry.
type Notification struct {
	ID          uuid.UUID
	HouseholdID uuid.UUID
	Kind        string
	Title       string
	Body        string
	Payload     json.RawMessage
	CreatedAt   time.Time
	ReadAt      *time.Time
}

// ListParams selects a page of the inbox, newest first.
type ListParams struct {
	UnreadOnly bool
	Before     *time.Time
	Limit      int
}

// List returns a page of the user's notifications and their unread count.
func (s *Service) List(ctx context.Context, user uuid.UUID, p ListParams) ([]Notification, int, error) {
	if p.Limit <= 0 || p.Limit > 100 {
		p.Limit = 30
	}
	rows, err := s.d.Pool.Query(ctx, `
		SELECT id, household_id, kind, title, body, payload, created_at, read_at
		FROM notification
		WHERE user_id = $1 AND (NOT $2 OR read_at IS NULL) AND ($3::timestamptz IS NULL OR created_at < $3)
		ORDER BY created_at DESC, id DESC LIMIT $4`, user, p.UnreadOnly, p.Before, p.Limit)
	if err != nil {
		return nil, 0, err
	}
	items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (n Notification, err error) {
		err = r.Scan(&n.ID, &n.HouseholdID, &n.Kind, &n.Title, &n.Body, &n.Payload, &n.CreatedAt, &n.ReadAt)
		return
	})
	if err != nil {
		return nil, 0, err
	}
	var unread int
	if err := s.d.Pool.QueryRow(ctx, `SELECT count(*) FROM notification WHERE user_id = $1 AND read_at IS NULL`, user).Scan(&unread); err != nil {
		return nil, 0, err
	}
	return items, unread, nil
}

// MarkRead marks the given notifications read; no ids marks all of the user's.
func (s *Service) MarkRead(ctx context.Context, user uuid.UUID, ids []uuid.UUID) error {
	_, err := s.d.Pool.Exec(ctx, `
		UPDATE notification SET read_at = now()
		WHERE user_id = $1 AND read_at IS NULL AND (coalesce(cardinality($2::uuid[]), 0) = 0 OR id = ANY($2))`, user, ids)
	return err
}

// --- preferences ---

func (s *Service) defaults() Prefs {
	return Prefs{
		DigestTime: SettingDigestTime.Get(s.d.Settings), LeadDays: SettingLeadDays.Get(s.d.Settings),
		LowAlerts: true, ThawAlerts: true,
	}
}

// resolve overlays a user's stored values on the system defaults.
func (s *Service) resolve(digest *string, lead *int, low, thaw *bool) Prefs {
	p := s.defaults()
	if digest != nil {
		p.DigestTime = *digest
	}
	if lead != nil {
		p.LeadDays = *lead
	}
	if low != nil {
		p.LowAlerts = *low
	}
	if thaw != nil {
		p.ThawAlerts = *thaw
	}
	return p
}

// GetPrefs returns the user's effective preferences.
func (s *Service) GetPrefs(ctx context.Context, user uuid.UUID) (Prefs, error) {
	var digest *string
	var lead *int
	var low, thaw *bool
	err := s.d.Pool.QueryRow(ctx, `SELECT digest_time, lead_days, low_alerts, thaw_alerts FROM notification_pref WHERE user_id = $1`, user).
		Scan(&digest, &lead, &low, &thaw)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Prefs{}, err
	}
	return s.resolve(digest, lead, low, thaw), nil
}

// PrefsUpdate changes only the fields that are set; the others keep their
// stored value (or keep following the system default).
type PrefsUpdate struct {
	DigestTime *string
	LeadDays   *int
	LowAlerts  *bool
	ThawAlerts *bool
}

// SetPrefs stores the given preferences after validating them.
func (s *Service) SetPrefs(ctx context.Context, user uuid.UUID, p PrefsUpdate) error {
	if p.DigestTime != nil && !timePattern.MatchString(*p.DigestTime) {
		return fmt.Errorf("%w: times are HH:MM (24 h)", ErrInvalid)
	}
	if p.LeadDays != nil && (*p.LeadDays < 0 || *p.LeadDays > 30) {
		return fmt.Errorf("%w: lead days are 0 to 30", ErrInvalid)
	}
	_, err := s.d.Pool.Exec(ctx, `
		INSERT INTO notification_pref (user_id, digest_time, lead_days, low_alerts, thaw_alerts)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (user_id) DO UPDATE SET
			digest_time = coalesce($2, notification_pref.digest_time),
			lead_days = coalesce($3, notification_pref.lead_days),
			low_alerts = coalesce($4, notification_pref.low_alerts),
			thaw_alerts = coalesce($5, notification_pref.thaw_alerts),
			updated_at = now()`,
		user, p.DigestTime, p.LeadDays, p.LowAlerts, p.ThawAlerts)
	return err
}
