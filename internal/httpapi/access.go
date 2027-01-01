package httpapi

// Connected apps and static keys: managing them from the app. Using them is
// internal/publicapi.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/access"
)

var accessStatus = map[*access.Error]int{
	access.ErrOff:           http.StatusServiceUnavailable,
	access.ErrStaticKeysOff: http.StatusForbidden,
	access.ErrAdminEnded:    http.StatusForbidden,
	access.ErrKeyEnded:      http.StatusConflict,
	access.ErrTooManyKeys:   http.StatusConflict,
}

// accessProblem is identityProblem for the access package's refusals.
func accessProblem(err error) (status int, code, detail string, ok bool) {
	var ae *access.Error
	if errors.As(err, &ae) {
		if st, known := accessStatus[ae]; known {
			return st, ae.Code, ae.Msg, true
		}
	}
	return 0, "", "", false
}

func toAPIAccess(e access.Entry, admin bool) ApiAccess {
	out := ApiAccess{
		Id: e.ID, Kind: ApiAccessKind(e.Kind), Name: e.Name, Scopes: make([]ApiScope, len(e.Scopes)),
		HouseholdId: e.HouseholdID, HouseholdName: optional(e.HouseholdName), ClientId: e.ClientID,
		CreatedAt: e.CreatedAt, LastUsedAt: e.LastUsedAt, ExpiresAt: e.ExpiresAt, EndedAt: e.EndedAt,
		CanAllow: e.Kind == access.KindOAuth && e.EndedAt != nil && (admin || !e.EndedByOther()),
	}
	for i, s := range e.Scopes {
		out.Scopes[i] = ApiScope(s)
	}
	if admin {
		out.UserId, out.UserName = &e.UserID, &e.UserName
	}
	return out
}

func (s *Server) accessOverview(es []access.Entry, admin bool) ApiAccessOverview {
	i := s.access.Info()
	out := ApiAccessOverview{
		Items: make([]ApiAccess, len(es)), PublicApi: i.Enabled, StaticKeys: i.StaticKeys,
		ApiUrl: i.Resource + "/v1", Resource: i.Resource, SignInServer: optional(i.Issuer), DevicePage: optional(i.DevicePage),
		ScriptClientId: optional(i.ScriptClientID), SiriShortcutUrl: optional(i.SiriShortcutURL),
	}
	for n, e := range es {
		out.Items[n] = toAPIAccess(e, admin)
	}
	return out
}

// ListMyConnectedApps serves listMyConnectedApps.
func (s *Server) ListMyConnectedApps(ctx context.Context, _ ListMyConnectedAppsRequestObject) (ListMyConnectedAppsResponseObject, error) {
	if s.access == nil {
		return nil, errNotWired
	}
	es, err := s.access.List(ctx)
	if err != nil {
		return nil, err
	}
	return ListMyConnectedApps200JSONResponse(s.accessOverview(es, false)), nil
}

// AdminListConnectedApps serves adminListConnectedApps.
func (s *Server) AdminListConnectedApps(ctx context.Context, _ AdminListConnectedAppsRequestObject) (AdminListConnectedAppsResponseObject, error) {
	if s.access == nil {
		return nil, errNotWired
	}
	es, err := s.access.AdminList(ctx)
	if err != nil {
		return nil, err
	}
	return AdminListConnectedApps200JSONResponse(s.accessOverview(es, true)), nil
}

// changeAccess runs one edit of an app or key.
func (s *Server) changeAccess(ctx context.Context, id uuid.UUID, admin bool,
	do func(*access.Service, context.Context, uuid.UUID) (access.Entry, error),
) (ApiAccess, error) {
	if s.access == nil {
		return ApiAccess{}, errNotWired
	}
	e, err := do(s.access, ctx, id)
	if err != nil {
		return ApiAccess{}, err
	}
	return toAPIAccess(e, admin), nil
}

// UpdateMyConnectedApp serves updateMyConnectedApp.
func (s *Server) UpdateMyConnectedApp(ctx context.Context, req UpdateMyConnectedAppRequestObject) (UpdateMyConnectedAppResponseObject, error) {
	a, err := s.changeAccess(ctx, req.AccessId, false, func(svc *access.Service, ctx context.Context, id uuid.UUID) (access.Entry, error) {
		return svc.Update(ctx, id, req.Body.Name, req.Body.HouseholdId)
	})
	if err != nil {
		return nil, err
	}
	return UpdateMyConnectedApp200JSONResponse(a), nil
}

// EndMyConnectedApp serves endMyConnectedApp.
func (s *Server) EndMyConnectedApp(ctx context.Context, req EndMyConnectedAppRequestObject) (EndMyConnectedAppResponseObject, error) {
	a, err := s.changeAccess(ctx, req.AccessId, false, (*access.Service).End)
	if err != nil {
		return nil, err
	}
	return EndMyConnectedApp200JSONResponse(a), nil
}

// AllowMyConnectedApp serves allowMyConnectedApp.
func (s *Server) AllowMyConnectedApp(ctx context.Context, req AllowMyConnectedAppRequestObject) (AllowMyConnectedAppResponseObject, error) {
	a, err := s.changeAccess(ctx, req.AccessId, false, (*access.Service).Allow)
	if err != nil {
		return nil, err
	}
	return AllowMyConnectedApp200JSONResponse(a), nil
}

// AdminEndConnectedApp serves adminEndConnectedApp.
func (s *Server) AdminEndConnectedApp(ctx context.Context, req AdminEndConnectedAppRequestObject) (AdminEndConnectedAppResponseObject, error) {
	a, err := s.changeAccess(ctx, req.AccessId, true, (*access.Service).AdminEnd)
	if err != nil {
		return nil, err
	}
	return AdminEndConnectedApp200JSONResponse(a), nil
}

// AdminAllowConnectedApp serves adminAllowConnectedApp.
func (s *Server) AdminAllowConnectedApp(ctx context.Context, req AdminAllowConnectedAppRequestObject) (AdminAllowConnectedAppResponseObject, error) {
	a, err := s.changeAccess(ctx, req.AccessId, true, (*access.Service).AdminAllow)
	if err != nil {
		return nil, err
	}
	return AdminAllowConnectedApp200JSONResponse(a), nil
}

// keyCreated answers createMyStaticKey; the key must not be cached anywhere.
type keyCreated ApiKeyCreated

// VisitCreateMyStaticKeyResponse implements CreateMyStaticKeyResponseObject.
func (k keyCreated) VisitCreateMyStaticKeyResponse(w http.ResponseWriter) error {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusCreated)
	return json.NewEncoder(w).Encode(ApiKeyCreated(k))
}

// CreateMyStaticKey serves createMyStaticKey.
func (s *Server) CreateMyStaticKey(ctx context.Context, req CreateMyStaticKeyRequestObject) (CreateMyStaticKeyResponseObject, error) {
	if s.access == nil {
		return nil, errNotWired
	}
	in := access.NewKey{Name: req.Body.Name, HouseholdID: req.Body.HouseholdId, Days: req.Body.ExpiresInDays}
	for _, sc := range req.Body.Scopes {
		in.Scopes = append(in.Scopes, string(sc))
	}
	e, key, err := s.access.CreateKey(ctx, in)
	if err != nil {
		return nil, err
	}
	return keyCreated{Key: key, Access: toAPIAccess(e, false)}, nil
}
