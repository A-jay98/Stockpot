package httpapi

import (
	"context"

	"github.com/a-jay98/stockpot/internal/identity"
)

func toOnboarding(o identity.Onboarding) Onboarding {
	return Onboarding{Seen: o.Seen, WhatsNewSeen: o.WhatsNewSeen, KnownUntil: o.KnownUntil, New: o.New}
}

// GetOnboarding serves getOnboarding.
func (s *Server) GetOnboarding(ctx context.Context, _ GetOnboardingRequestObject) (GetOnboardingResponseObject, error) {
	o, err := s.identity.GetOnboarding(ctx)
	if err != nil {
		return nil, err
	}
	return GetOnboarding200JSONResponse(toOnboarding(o)), nil
}

// UpdateOnboarding serves updateOnboarding.
func (s *Server) UpdateOnboarding(ctx context.Context, req UpdateOnboardingRequestObject) (UpdateOnboardingResponseObject, error) {
	up := identity.OnboardingUpdate{WhatsNewSeen: req.Body.WhatsNewSeen}
	if req.Body.Seen != nil {
		up.Seen = *req.Body.Seen
	}
	if req.Body.ResetTips != nil {
		up.ResetTips = *req.Body.ResetTips
	}
	o, err := s.identity.UpdateOnboarding(ctx, up)
	if err != nil {
		return nil, err
	}
	return UpdateOnboarding200JSONResponse(toOnboarding(o)), nil
}

// AdminResetOnboarding serves adminResetOnboarding.
func (s *Server) AdminResetOnboarding(ctx context.Context, req AdminResetOnboardingRequestObject) (AdminResetOnboardingResponseObject, error) {
	if err := s.identity.AdminResetOnboarding(ctx, req.UserId); err != nil {
		return nil, err
	}
	return AdminResetOnboarding204Response{}, nil
}
