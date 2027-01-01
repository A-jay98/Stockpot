package publicapi

import (
	"bytes"
	"context"

	"github.com/a-jay98/stockpot/api"
)

// Server implements StrictServerInterface on a Service.
type Server struct{ svc *Service }

var _ StrictServerInterface = (*Server)(nil)

// GetContract serves getContract.
func (*Server) GetContract(context.Context, GetContractRequestObject) (GetContractResponseObject, error) {
	return GetContract200ApplicationyamlResponse{Body: bytes.NewReader(api.PublicYAML), ContentLength: int64(len(api.PublicYAML))}, nil
}

// GetMe serves getMe.
func (s *Server) GetMe(ctx context.Context, _ GetMeRequestObject) (GetMeResponseObject, error) {
	c, err := s.svc.Me(ctx)
	if err != nil {
		return nil, err
	}
	return GetMe200JSONResponse{
		Person: c.Person, Household: c.Household, App: c.App, Scopes: toScopes(c.Scopes), KeyExpiresAt: c.KeyExpiresAt,
	}, nil
}
