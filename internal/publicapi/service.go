// Package publicapi serves the contract in api/public.yaml: the API that
// connected apps and static keys use. It shares nothing with the app's own
// API (internal/httpapi) but request plumbing: this one takes only bearer
// credentials, that one only the session cookie.
//
// Service holds what the operations do, on plain structs and without HTTP,
// so an MCP server can offer the same ones. Server adapts it to the
// generated interface.
package publicapi

//go:generate go tool oapi-codegen -config oapi-codegen.yaml ../../api/public.yaml

import (
	"context"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/catalog"
	"github.com/a-jay98/stockpot/internal/commands"
	"github.com/a-jay98/stockpot/internal/identity"
)

// Service implements the operations. Every method takes the caller from
// access.GrantFrom(ctx) and expects scopes to have been checked.
type Service struct {
	Pool *pgxpool.Pool
	// Commands applies writes (commands.Service.Do). Its registry needs the
	// catalog, inventory and shopping commands.
	Commands *commands.Service
	// Resolver tells which ingredient a new name is.
	Resolver catalog.Resolver
	// LLM tells run-together dictated names apart. Nil: they stay one item.
	LLM Gateway

	// writing has a one-slot channel per household, see turn.
	writing sync.Map
}

// Connection is what a credential stands for.
type Connection struct {
	Person       string
	Household    string
	App          string
	Scopes       []string
	KeyExpiresAt *time.Time
}

// Me describes the caller's connection.
func (s *Service) Me(ctx context.Context) (Connection, error) {
	g := access.GrantFrom(ctx)
	hh, err := identity.HouseholdID(ctx)
	if err != nil {
		return Connection{}, err
	}
	if g == nil {
		return Connection{}, identity.ErrUnauthenticated
	}
	c := Connection{Person: g.Principal.DisplayName, App: g.Name, Scopes: g.Scopes, KeyExpiresAt: g.ExpiresAt}
	err = s.Pool.QueryRow(ctx, `SELECT name FROM household WHERE id = $1`, hh).Scan(&c.Household)
	return c, err
}
