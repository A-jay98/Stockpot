package httpapi

// Handlers for sign-in, the account, invites and admin user management.
// The logic lives in internal/identity; these map types.

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/identity"
	"github.com/a-jay98/stockpot/internal/reqctx"
)

// --- session cookie and middleware ---------------------------------------------

func sessionCookie(tok identity.SessionToken) string {
	c := &http.Cookie{
		Name: identity.SessionCookie, Value: tok.Token, Path: "/",
		Expires: tok.ExpiresAt.UTC(), MaxAge: max(int(time.Until(tok.ExpiresAt).Seconds()), 1),
		Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
	}
	return c.String()
}

// loginCookie is SameSite=Lax so it comes back on the redirect from the
// identity provider.
func loginCookie(l identity.LoginRedirect) string {
	c := &http.Cookie{
		Name: identity.LoginCookie, Value: l.Browser, Path: "/", MaxAge: int(l.TTL.Seconds()),
		Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
	}
	return c.String()
}

func clearSessionCookie() string {
	c := &http.Cookie{
		Name: identity.SessionCookie, Value: "", Path: "/", MaxAge: -1,
		Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
	}
	return c.String()
}

// SessionLoader loads the caller's session from its cookie into the request
// context (identity.PrincipalFrom, reqctx.Info). An invalid cookie is
// cleared and the request goes on anonymous; authorization decides.
func SessionLoader(svc *identity.Service) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := r.Cookie(identity.SessionCookie)
			if err != nil || c.Value == "" {
				next.ServeHTTP(w, r)
				return
			}
			p, tok, err := svc.Authenticate(r.Context(), c.Value)
			switch {
			case errors.Is(err, identity.ErrUnauthenticated):
				w.Header().Add("Set-Cookie", clearSessionCookie())
				next.ServeHTTP(w, r)
				return
			case err != nil:
				writeProblem(w, r, http.StatusInternalServerError, CodeInternal, "")
				return
			}
			if tok.Token != "" {
				// Sliding expiry: keep the cookie's lifetime in step with the row.
				w.Header().Add("Set-Cookie", sessionCookie(tok))
			}
			markRequest(r.Context(), p)
			next.ServeHTTP(w, r.WithContext(identity.WithPrincipal(r.Context(), p)))
		})
	}
}

// markRequest records who is calling, for the access log and audit events.
func markRequest(ctx context.Context, p *identity.Principal) {
	if info := reqctx.From(ctx); info != nil && p != nil {
		info.UserID, info.SessionID, info.HouseholdID = p.UserID, p.SessionID, p.HouseholdID
	}
}

// IdentityAuthorizer enforces x-roles with the identity policy.
type IdentityAuthorizer struct{}

// Authorize implements Authorizer.
func (IdentityAuthorizer) Authorize(r *http.Request, roles []string) error {
	switch err := identity.Allow(identity.PrincipalFrom(r.Context()), roles); {
	case err == nil:
		return nil
	case errors.Is(err, identity.ErrUnauthenticated):
		return ErrUnauthenticated
	default:
		return ErrForbidden
	}
}

// --- error mapping ---------------------------------------------------------------

var identityStatus = map[*identity.Error]int{
	identity.ErrUnauthenticated:     http.StatusUnauthorized,
	identity.ErrForbidden:           http.StatusForbidden,
	identity.ErrNotFound:            http.StatusNotFound,
	identity.ErrSignInNotConfigured: http.StatusServiceUnavailable,
	identity.ErrProviderUnavailable: http.StatusBadGateway,
	identity.ErrCeremonyInvalid:     http.StatusBadRequest,
	identity.ErrCredentialInvalid:   http.StatusUnauthorized,
	identity.ErrNotInGroup:          http.StatusForbidden,
	identity.ErrAccountDisabled:     http.StatusForbidden,
	identity.ErrInviteInvalid:       http.StatusGone,
	identity.ErrSignupNotConfigured: http.StatusServiceUnavailable,
	identity.ErrLastAdmin:           http.StatusConflict,
	identity.ErrUserLinked:          http.StatusConflict,
	identity.ErrNoHousehold:         http.StatusConflict,
	identity.ErrHasFamily:           http.StatusConflict,
	identity.ErrAlreadyMember:       http.StatusConflict,
	identity.ErrHouseholdFull:       http.StatusConflict,
	identity.ErrHouseholdDisabled:   http.StatusForbidden,
	identity.ErrOwnHousehold:        http.StatusConflict,
}

// identityProblem maps an identity error to a problem, or reports false
// for an unexpected error (a 500 whose cause stays in the log).
func identityProblem(err error) (status int, code, detail string, ok bool) {
	var ie *identity.Error
	if errors.As(err, &ie) {
		if st, known := identityStatus[ie]; known {
			return st, ie.Code, ie.Msg, true
		}
	}
	var ve *identity.ValidationError
	if errors.As(err, &ve) {
		return http.StatusUnprocessableEntity, "invalid_value", ve.Error(), true
	}
	return 0, "", "", false
}

// --- conversions -----------------------------------------------------------------

func toMe(m identity.Me) Me {
	out := Me{User: toUser(m.UserDetail), Households: toMemberships(m.Households), MaxPeople: m.MaxPeople}
	if m.ActiveHouseholdID != uuid.Nil {
		id := m.ActiveHouseholdID
		out.ActiveHouseholdId = &id
	}
	return out
}

func toUser(u identity.UserDetail) User {
	return User{
		Id: u.ID, DisplayName: u.DisplayName, Status: UserStatus(u.Status),
		SystemRole: SystemRole(u.SystemRole), CreatedAt: u.CreatedAt, LastLoginAt: u.LastLoginAt,
	}
}

func toAdminUser(u identity.UserDetail) AdminUser {
	return AdminUser{
		Id: u.ID, DisplayName: u.DisplayName, Status: UserStatus(u.Status),
		SystemRole: SystemRole(u.SystemRole), CreatedAt: u.CreatedAt, LastLoginAt: u.LastLoginAt,
		Households: toMemberships(u.Households), PocketId: u.Linked,
	}
}

func toMemberships(ms []identity.Membership) []HouseholdMembership {
	out := make([]HouseholdMembership, len(ms))
	for i, m := range ms {
		out[i] = HouseholdMembership{HouseholdId: m.HouseholdID, Name: m.Name, Role: HouseholdRole(m.Role), Disabled: m.Disabled}
	}
	return out
}

func toSessions(ss []identity.SessionInfo) []Session {
	out := make([]Session, len(ss))
	for i, s := range ss {
		out[i] = Session{
			Id: s.ID, CreatedAt: s.CreatedAt, LastSeenAt: s.LastSeenAt, ExpiresAt: s.ExpiresAt,
			UserAgent: s.UserAgent, Current: s.Current,
		}
		if s.Ip != nil {
			ip := s.Ip.String()
			out[i].Ip = &ip
		}
	}
	return out
}

func toInvite(i identity.Invite) Invite {
	out := Invite{
		Id: i.ID, Kind: InviteKind(i.Kind), HouseholdName: i.HouseholdName, Role: HouseholdRole(i.Role),
		Note: i.Note, CreatedBy: i.CreatedBy, CreatedByName: i.CreatedByName, CreatedAt: i.CreatedAt,
		ExpiresAt: i.ExpiresAt, AcceptedAt: i.AcceptedAt, AcceptedBy: i.AcceptedBy, Status: InviteStatus(i.Status),
	}
	if i.HouseholdID != uuid.Nil {
		hh := i.HouseholdID
		out.HouseholdId = &hh
	}
	return out
}

// --- sign-in --------------------------------------------------------------------------

// loginError is the sign-in page showing code, with a retry back to next.
func loginError(code, next string) *string {
	q := url.Values{"error": {code}}
	if next = identity.SafeReturnTo(next); next != "/" {
		q.Set("next", next)
	}
	loc := "/login?" + q.Encode()
	return &loc
}

// browserErrorCode is the code a sign-in failure shows on /login. An
// unexpected error is logged and shown as "internal".
func browserErrorCode(ctx context.Context, err error) string {
	var ie *identity.Error
	if errors.As(err, &ie) {
		if _, known := identityStatus[ie]; known {
			if errors.Is(err, identity.ErrProviderUnavailable) || errors.Is(err, identity.ErrCredentialInvalid) {
				slog.WarnContext(ctx, "sign-in failed", "err", err)
			}
			return ie.Code
		}
	}
	slog.ErrorContext(ctx, "sign-in failed", "err", err)
	return CodeInternal
}

// Login serves login: a browser navigation to Pocket ID.
func (s *Server) Login(ctx context.Context, req LoginRequestObject) (LoginResponseObject, error) {
	returnTo := deref(req.Params.ReturnTo)
	login, err := s.identity.BeginLogin(ctx, returnTo, deref(req.Params.UnderscoreUnderscoreHostStockpotLogin))
	if err != nil {
		return Login302Response{Headers: Login302ResponseHeaders{Location: loginError(browserErrorCode(ctx, err), returnTo)}}, nil
	}
	cookie := loginCookie(login)
	return Login302Response{Headers: Login302ResponseHeaders{Location: &login.URL, SetCookie: &cookie}}, nil
}

// AuthCallback serves authCallback: Pocket ID's redirect back.
func (s *Server) AuthCallback(ctx context.Context, req AuthCallbackRequestObject) (AuthCallbackResponseObject, error) {
	if e := deref(req.Params.Error); e != "" {
		code := identity.ErrCredentialInvalid.Code
		if e == "access_denied" {
			code = "access_denied"
		} else {
			slog.WarnContext(ctx, "sign-in refused by the identity provider", "error", e)
		}
		return AuthCallback302Response{Headers: AuthCallback302ResponseHeaders{Location: loginError(code, "")}}, nil
	}
	tok, returnTo, err := s.identity.FinishLogin(ctx, deref(req.Params.State), deref(req.Params.Code),
		deref(req.Params.UnderscoreUnderscoreHostStockpotLogin))
	if err != nil {
		return AuthCallback302Response{Headers: AuthCallback302ResponseHeaders{Location: loginError(browserErrorCode(ctx, err), returnTo)}}, nil
	}
	cookie := sessionCookie(tok)
	return AuthCallback302Response{Headers: AuthCallback302ResponseHeaders{Location: &returnTo, SetCookie: &cookie}}, nil
}

// Logout serves logout.
func (s *Server) Logout(ctx context.Context, _ LogoutRequestObject) (LogoutResponseObject, error) {
	if err := s.identity.Logout(ctx); err != nil && !errors.Is(err, identity.ErrNotFound) {
		return nil, err
	}
	c := clearSessionCookie()
	return Logout204Response{Headers: Logout204ResponseHeaders{SetCookie: &c}}, nil
}

// --- account ----------------------------------------------------------------------------

// GetMe serves getMe.
func (s *Server) GetMe(ctx context.Context, _ GetMeRequestObject) (GetMeResponseObject, error) {
	me, err := s.identity.Me(ctx)
	if err != nil {
		return nil, err
	}
	return GetMe200JSONResponse(toMe(me)), nil
}

// StartFamily serves startFamily.
func (s *Server) StartFamily(ctx context.Context, req StartFamilyRequestObject) (StartFamilyResponseObject, error) {
	me, err := s.identity.StartFamily(ctx, req.Body.Name)
	if err != nil {
		return nil, err
	}
	markRequest(ctx, identity.PrincipalFrom(ctx))
	return StartFamily201JSONResponse(toMe(me)), nil
}

// SwitchHousehold serves switchHousehold.
func (s *Server) SwitchHousehold(ctx context.Context, req SwitchHouseholdRequestObject) (SwitchHouseholdResponseObject, error) {
	me, err := s.identity.SwitchHousehold(ctx, req.Body.HouseholdId)
	if err != nil {
		return nil, err
	}
	markRequest(ctx, identity.PrincipalFrom(ctx))
	return SwitchHousehold200JSONResponse(toMe(me)), nil
}

// ListMySessions serves listMySessions.
func (s *Server) ListMySessions(ctx context.Context, _ ListMySessionsRequestObject) (ListMySessionsResponseObject, error) {
	ss, err := s.identity.ListMySessions(ctx)
	if err != nil {
		return nil, err
	}
	return ListMySessions200JSONResponse(toSessions(ss)), nil
}

// RevokeMySession serves revokeMySession.
func (s *Server) RevokeMySession(ctx context.Context, req RevokeMySessionRequestObject) (RevokeMySessionResponseObject, error) {
	if err := s.identity.RevokeMySession(ctx, req.SessionId); err != nil {
		return nil, err
	}
	return RevokeMySession204Response{}, nil
}

// --- invites ------------------------------------------------------------------------------

// ListInvites serves listInvites.
func (s *Server) ListInvites(ctx context.Context, req ListInvitesRequestObject) (ListInvitesResponseObject, error) {
	hh := uuid.Nil
	if req.Params.HouseholdId != nil {
		hh = *req.Params.HouseholdId
	}
	all := req.Params.All != nil && *req.Params.All
	invs, err := s.identity.ListInvites(ctx, hh, all)
	if err != nil {
		return nil, err
	}
	out := make(ListInvites200JSONResponse, len(invs))
	for i, inv := range invs {
		out[i] = toInvite(inv)
	}
	return out, nil
}

// CreateInvite serves createInvite.
func (s *Server) CreateInvite(ctx context.Context, req CreateInviteRequestObject) (CreateInviteResponseObject, error) {
	hh := uuid.Nil
	if req.Body.HouseholdId != nil {
		hh = *req.Body.HouseholdId
	}
	note := ""
	if req.Body.Note != nil {
		note = *req.Body.Note
	}
	var inv identity.NewInvite
	var err error
	if req.Body.Kind != nil && *req.Body.Kind == InviteKindFamily {
		if req.Body.HouseholdId != nil {
			return nil, &identity.ValidationError{Field: "householdId", Msg: "a family invite makes a new household"}
		}
		inv, err = s.identity.CreateFamilyInvite(ctx, note)
	} else {
		inv, err = s.identity.CreateInvite(ctx, hh, string(req.Body.Role), note)
	}
	if err != nil {
		return nil, err
	}
	return CreateInvite201JSONResponse{Invite: toInvite(inv.Invite), Code: inv.Code, Url: inv.URL}, nil
}

// RevokeInvite serves revokeInvite.
func (s *Server) RevokeInvite(ctx context.Context, req RevokeInviteRequestObject) (RevokeInviteResponseObject, error) {
	if err := s.identity.RevokeInvite(ctx, req.InviteId); err != nil {
		return nil, err
	}
	return RevokeInvite204Response{}, nil
}

// InspectInvite serves inspectInvite.
func (s *Server) InspectInvite(ctx context.Context, req InspectInviteRequestObject) (InspectInviteResponseObject, error) {
	info, err := s.identity.InspectInvite(ctx, req.Body.Code)
	if err != nil {
		return nil, err
	}
	return InspectInvite200JSONResponse{Kind: InviteKind(info.Kind), HouseholdName: info.HouseholdName, Role: HouseholdRole(info.Role), ExpiresAt: info.ExpiresAt}, nil
}

// InviteSignup serves inviteSignup.
func (s *Server) InviteSignup(ctx context.Context, req InviteSignupRequestObject) (InviteSignupResponseObject, error) {
	tok, err := s.identity.InviteSignup(ctx, req.Body.Code)
	if err != nil {
		return nil, err
	}
	return InviteSignup200JSONResponse{Url: tok.URL, ExpiresAt: tok.ExpiresAt}, nil
}

// JoinWithInvite serves joinWithInvite.
func (s *Server) JoinWithInvite(ctx context.Context, req JoinWithInviteRequestObject) (JoinWithInviteResponseObject, error) {
	me, err := s.identity.JoinWithInvite(ctx, req.Body.Code, deref(req.Body.FamilyName))
	if err != nil {
		return nil, err
	}
	return JoinWithInvite200JSONResponse(toMe(me)), nil
}

// --- admin: users ----------------------------------------------------------------------------

// AdminListUsers serves adminListUsers.
func (s *Server) AdminListUsers(ctx context.Context, req AdminListUsersRequestObject) (AdminListUsersResponseObject, error) {
	status := ""
	if req.Params.Status != nil {
		status = string(*req.Params.Status)
	}
	us, err := s.identity.AdminListUsers(ctx, status)
	if err != nil {
		return nil, err
	}
	out := make(AdminListUsers200JSONResponse, len(us))
	for i, u := range us {
		out[i] = toAdminUser(u)
	}
	return out, nil
}

// AdminUpdateUser serves adminUpdateUser.
func (s *Server) AdminUpdateUser(ctx context.Context, req AdminUpdateUserRequestObject) (AdminUpdateUserResponseObject, error) {
	var up identity.UserUpdate
	if req.Body.Status != nil {
		st := string(*req.Body.Status)
		up.Status = &st
	}
	u, err := s.identity.AdminUpdateUser(ctx, req.UserId, up)
	if err != nil {
		return nil, err
	}
	return AdminUpdateUser200JSONResponse(toAdminUser(u)), nil
}

// AdminRemoveUser serves adminRemoveUser.
func (s *Server) AdminRemoveUser(ctx context.Context, req AdminRemoveUserRequestObject) (AdminRemoveUserResponseObject, error) {
	u, err := s.identity.AdminRemoveUser(ctx, req.UserId)
	if err != nil {
		return nil, err
	}
	return AdminRemoveUser200JSONResponse(toAdminUser(u)), nil
}

// AdminListUserSessions serves adminListUserSessions.
func (s *Server) AdminListUserSessions(ctx context.Context, req AdminListUserSessionsRequestObject) (AdminListUserSessionsResponseObject, error) {
	ss, err := s.identity.AdminListSessions(ctx, req.UserId)
	if err != nil {
		return nil, err
	}
	return AdminListUserSessions200JSONResponse(toSessions(ss)), nil
}

// AdminRevokeSession serves adminRevokeSession.
func (s *Server) AdminRevokeSession(ctx context.Context, req AdminRevokeSessionRequestObject) (AdminRevokeSessionResponseObject, error) {
	if err := s.identity.AdminRevokeSession(ctx, req.SessionId); err != nil {
		return nil, err
	}
	return AdminRevokeSession204Response{}, nil
}

// AdminListHouseholds serves adminListHouseholds.
func (s *Server) AdminListHouseholds(ctx context.Context, _ AdminListHouseholdsRequestObject) (AdminListHouseholdsResponseObject, error) {
	hs, err := s.identity.AdminListHouseholds(ctx)
	if err != nil {
		return nil, err
	}
	out := make(AdminListHouseholds200JSONResponse, len(hs))
	for i, h := range hs {
		out[i] = Household{Id: h.ID, Name: h.Name, CreatedAt: h.CreatedAt, MemberCount: int(h.MemberCount)}
	}
	return out, nil
}

// AdminListFamilies serves adminListFamilies.
func (s *Server) AdminListFamilies(ctx context.Context, _ AdminListFamiliesRequestObject) (AdminListFamiliesResponseObject, error) {
	fs, err := s.identity.AdminListFamilies(ctx)
	if err != nil {
		return nil, err
	}
	out := make(AdminListFamilies200JSONResponse, len(fs))
	for i, f := range fs {
		ms := make([]AdminFamilyMember, len(f.Members))
		for j, m := range f.Members {
			ms[j] = AdminFamilyMember{
				Id: m.ID, DisplayName: m.DisplayName, Role: HouseholdRole(m.Role), Status: UserStatus(m.Status),
				JoinedAt: m.JoinedAt, LastSeenAt: m.LastSeenAt,
			}
		}
		out[i] = AdminFamily{
			Id: f.ID, Name: f.Name, CreatedAt: f.CreatedAt, Disabled: f.DisabledAt != nil, DisabledAt: f.DisabledAt,
			LastActiveAt: f.LastActiveAt, Members: ms, PendingInvites: f.PendingInvites,
			KitchenItems: f.KitchenItems, ListItems: f.ListItems, Recipes: f.Recipes,
		}
	}
	return out, nil
}

// AdminUpdateFamily serves adminUpdateFamily.
func (s *Server) AdminUpdateFamily(ctx context.Context, req AdminUpdateFamilyRequestObject) (AdminUpdateFamilyResponseObject, error) {
	if err := s.identity.AdminSetFamilyDisabled(ctx, req.HouseholdId, req.Body.Disabled); err != nil {
		return nil, err
	}
	return AdminUpdateFamily204Response{}, nil
}

// ListHouseholdMembers serves listHouseholdMembers.
func (s *Server) ListHouseholdMembers(ctx context.Context, _ ListHouseholdMembersRequestObject) (ListHouseholdMembersResponseObject, error) {
	ms, err := s.identity.Members(ctx)
	if err != nil {
		return nil, err
	}
	out := make(ListHouseholdMembers200JSONResponse, len(ms))
	for i, m := range ms {
		out[i] = HouseholdMember{Id: m.ID, DisplayName: m.DisplayName, Role: HouseholdRole(m.Role), SharesShopping: m.SharesShopping}
	}
	return out, nil
}
