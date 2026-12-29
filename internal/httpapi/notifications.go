package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/alerts"
	"github.com/a-jay98/stockpot/internal/identity"
)

// Alerts is the part of alerts.Service the API uses.
type Alerts interface {
	List(ctx context.Context, user uuid.UUID, p alerts.ListParams) ([]alerts.Notification, int, error)
	MarkRead(ctx context.Context, user uuid.UUID, ids []uuid.UUID) error
	GetPrefs(ctx context.Context, user uuid.UUID) (alerts.Prefs, error)
	SetPrefs(ctx context.Context, user uuid.UUID, p alerts.PrefsUpdate) error
}

var _ Alerts = (*alerts.Service)(nil)

// alertsUser returns the signed-in user, or a 503 problem when alerts are not
// wired in this build.
func (s *Server) alertsUser(ctx context.Context) (uuid.UUID, *Problem) {
	if s.alerts == nil {
		p := problemCtx(ctx, http.StatusServiceUnavailable, CodeNotFound, "Notifications are not available in this build.")
		return uuid.Nil, &p
	}
	p := identity.PrincipalFrom(ctx)
	if p == nil {
		pr := problemCtx(ctx, http.StatusUnauthorized, CodeUnauthenticated, "Sign in to continue.")
		return uuid.Nil, &pr
	}
	return p.UserID, nil
}

// ListNotifications serves listNotifications.
func (s *Server) ListNotifications(ctx context.Context, req ListNotificationsRequestObject) (ListNotificationsResponseObject, error) {
	user, p := s.alertsUser(ctx)
	if p != nil {
		return ListNotificationsdefaultApplicationProblemPlusJSONResponse{Body: *p, StatusCode: p.Status}, nil
	}
	lp := alerts.ListParams{Before: req.Params.Before}
	if req.Params.Unread != nil {
		lp.UnreadOnly = *req.Params.Unread
	}
	if req.Params.Limit != nil {
		lp.Limit = *req.Params.Limit
	}
	items, unread, err := s.alerts.List(ctx, user, lp)
	if err != nil {
		return nil, err
	}
	out := NotificationList{Items: make([]Notification, 0, len(items)), Unread: unread}
	for _, n := range items {
		item := Notification{
			Id: n.ID, HouseholdId: n.HouseholdID, Kind: NotificationKind(n.Kind),
			Title: n.Title, Body: n.Body, CreatedAt: n.CreatedAt, Read: n.ReadAt != nil,
		}
		var payload map[string]interface{}
		if json.Unmarshal(n.Payload, &payload) == nil && len(payload) > 0 {
			item.Payload = &payload
		}
		out.Items = append(out.Items, item)
	}
	return ListNotifications200JSONResponse(out), nil
}

// MarkNotificationsRead serves markNotificationsRead.
func (s *Server) MarkNotificationsRead(ctx context.Context, req MarkNotificationsReadRequestObject) (MarkNotificationsReadResponseObject, error) {
	user, p := s.alertsUser(ctx)
	if p != nil {
		return MarkNotificationsReaddefaultApplicationProblemPlusJSONResponse{Body: *p, StatusCode: p.Status}, nil
	}
	var ids []uuid.UUID
	if req.Body != nil && req.Body.Ids != nil {
		ids = *req.Body.Ids
	}
	if err := s.alerts.MarkRead(ctx, user, ids); err != nil {
		return nil, err
	}
	return MarkNotificationsRead204Response{}, nil
}

func prefsOut(p alerts.Prefs) NotificationPreferences {
	return NotificationPreferences{DigestTime: p.DigestTime, LeadDays: p.LeadDays, LowAlerts: p.LowAlerts, ThawAlerts: p.ThawAlerts}
}

// GetNotificationPreferences serves getNotificationPreferences.
func (s *Server) GetNotificationPreferences(ctx context.Context, _ GetNotificationPreferencesRequestObject) (GetNotificationPreferencesResponseObject, error) {
	user, p := s.alertsUser(ctx)
	if p != nil {
		return GetNotificationPreferencesdefaultApplicationProblemPlusJSONResponse{Body: *p, StatusCode: p.Status}, nil
	}
	prefs, err := s.alerts.GetPrefs(ctx, user)
	if err != nil {
		return nil, err
	}
	return GetNotificationPreferences200JSONResponse(prefsOut(prefs)), nil
}

// SetNotificationPreferences serves setNotificationPreferences.
func (s *Server) SetNotificationPreferences(ctx context.Context, req SetNotificationPreferencesRequestObject) (SetNotificationPreferencesResponseObject, error) {
	user, p := s.alertsUser(ctx)
	if p != nil {
		return SetNotificationPreferencesdefaultApplicationProblemPlusJSONResponse{Body: *p, StatusCode: p.Status}, nil
	}
	b := req.Body
	in := alerts.PrefsUpdate{DigestTime: b.DigestTime, LeadDays: b.LeadDays, LowAlerts: b.LowAlerts, ThawAlerts: b.ThawAlerts}
	if err := s.alerts.SetPrefs(ctx, user, in); err != nil {
		if errors.Is(err, alerts.ErrInvalid) {
			pr := problemCtx(ctx, http.StatusUnprocessableEntity, CodeInvalidValue, err.Error())
			return SetNotificationPreferencesdefaultApplicationProblemPlusJSONResponse{Body: pr, StatusCode: pr.Status}, nil
		}
		return nil, err
	}
	prefs, err := s.alerts.GetPrefs(ctx, user)
	if err != nil {
		return nil, err
	}
	return SetNotificationPreferences200JSONResponse(prefsOut(prefs)), nil
}
