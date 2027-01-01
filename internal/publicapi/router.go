package publicapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/getkin/kin-openapi/openapi3filter"
	"github.com/getkin/kin-openapi/routers"
	"github.com/getkin/kin-openapi/routers/gorillamux"
	"github.com/go-chi/chi/v5"
	nethttpmiddleware "github.com/oapi-codegen/nethttp-middleware"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/httpapi"
)

const (
	// Prefix is where the public API lives; the app's own API is the rest of /api.
	Prefix  = "/api/public"
	baseURL = Prefix + "/v1"

	// maxBodyBytes caps request bodies; the largest useful one is a long
	// shopping list.
	maxBodyBytes = 64 << 10

	scopePublic = "public" // x-scopes: no credential needed
)

// Split serves public under Prefix and app everywhere else.
func Split(public, app http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == Prefix || strings.HasPrefix(r.URL.Path, Prefix+"/") {
			public.ServeHTTP(w, r)
			return
		}
		app.ServeHTTP(w, r)
	})
}

// Options are the parts of the pipeline from outside.
type Options struct {
	// Access checks credentials. Required.
	Access *access.Service
	// AccessLog receives every request. Default: a log line.
	AccessLog httpapi.AccessLogger
}

// NewHandler serves svc under Prefix/v1. Middleware, outermost first:
// request id → recover → real IP → access log → CORS → on/off switch →
// credential and scope (x-scopes) → body cap → OpenAPI validation →
// handler. Cookies are never read, so there is nothing a page could abuse
// from another origin.
func NewHandler(svc *Service, opts Options) (http.Handler, error) {
	if svc == nil || opts.Access == nil {
		return nil, errors.New("publicapi: a Service and Options.Access are required")
	}
	spec, err := GetSpec()
	if err != nil {
		return nil, fmt.Errorf("load public openapi spec: %w", err)
	}
	return newHandler(spec, &Server{svc: svc}, opts)
}

func newHandler(spec *openapi3.T, si StrictServerInterface, opts Options) (http.Handler, error) {
	if opts.AccessLog == nil {
		opts.AccessLog = httpapi.SlogAccessLogger{}
	}
	scopes, err := ParseScopes(spec)
	if err != nil {
		return nil, fmt.Errorf("public openapi x-scopes: %w", err)
	}
	authn, err := authorize(spec, scopes, opts.Access)
	if err != nil {
		return nil, err
	}

	fail := func(w http.ResponseWriter, r *http.Request, err error) {
		if f, ok := refusalFor(err); ok {
			f.write(w, r)
			return
		}
		// The cause goes to the log, never to the client.
		slog.ErrorContext(r.Context(), "handler failed", "method", r.Method, "path", r.URL.Path, "err", err)
		internal.write(w, r)
	}
	strict := NewStrictHandlerWithOptions(si, nil, StrictHTTPServerOptions{
		RequestErrorHandlerFunc: func(w http.ResponseWriter, r *http.Request, err error) {
			slog.InfoContext(r.Context(), "bad request", "err", err)
			badRequest.write(w, r)
		},
		ResponseErrorHandlerFunc: fail,
	})

	r := chi.NewRouter()
	r.NotFound(notFound.write)
	r.MethodNotAllowed(methodNotAllowed.write)
	r.Use(httpapi.Plumbing(opts.AccessLog, internal.write)...)
	r.Use(
		cors,
		switchedOn(opts.Access),
		authn,
		limitBody,
		nethttpmiddleware.OapiRequestValidatorWithOptions(spec, &nethttpmiddleware.Options{
			SilenceServersWarning: true, // the server URL is relative
			// Credentials were checked above; the validator checks shape only.
			Options:              openapi3filter.Options{AuthenticationFunc: openapi3filter.NoopAuthenticationFunc},
			ErrorHandlerWithOpts: rejectRequest,
		}),
	)
	return HandlerWithOptions(strict, ChiServerOptions{
		BaseURL: baseURL, BaseRouter: r,
		// A path or header value of the wrong type, which the validator lets through.
		ErrorHandlerFunc: func(w http.ResponseWriter, r *http.Request, err error) {
			f := badRequest
			var format *InvalidParamFormatError
			if errors.As(err, &format) {
				f.detail = format.ParamName + ": not a valid value"
			}
			f.write(w, r)
		},
	}), nil
}

// ParseScopes reads x-scopes from every operation, by operation id. A
// missing list or an unknown scope is an error, so no operation can ship
// without a deliberate policy. Empty means any valid credential.
func ParseScopes(spec *openapi3.T) (map[string][]string, error) {
	out := map[string][]string{}
	var errs []error
	for path, item := range spec.Paths.Map() {
		for method, op := range item.Operations() {
			scopes, err := scopesOf(op)
			if err != nil {
				errs = append(errs, fmt.Errorf("%s %s: %w", method, path, err))
				continue
			}
			out[op.OperationID] = scopes
		}
	}
	return out, errors.Join(errs...)
}

func scopesOf(op *openapi3.Operation) ([]string, error) {
	if op.OperationID == "" {
		return nil, errors.New("missing operationId")
	}
	raw, ok := op.Extensions["x-scopes"]
	if !ok {
		return nil, errors.New("missing x-scopes")
	}
	list, ok := raw.([]any)
	if !ok {
		return nil, errors.New("x-scopes must be a list")
	}
	scopes := make([]string, 0, len(list))
	for _, v := range list {
		s, ok := v.(string)
		if !ok || (s != scopePublic && !slices.Contains(access.Scopes, s)) {
			return nil, fmt.Errorf("x-scopes: unknown scope %v", v)
		}
		scopes = append(scopes, s)
	}
	if slices.Contains(scopes, scopePublic) && len(scopes) > 1 {
		return nil, errors.New("x-scopes: public stands alone")
	}
	return scopes, nil
}

// cors lets pages of any origin call the API: they have to hold a token, and
// no cookie is ever sent or read. Preflights are answered here. Nothing the
// API says may be cached.
func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Access-Control-Expose-Headers", "Retry-After, WWW-Authenticate, X-Request-Id")
		h.Set("Cache-Control", "no-store")
		if r.Method == http.MethodOptions {
			h.Set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE")
			h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key")
			h.Set("Access-Control-Max-Age", "3600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// switchedOn answers 503 to everything, the contract included, while
// flag.public_api is off.
func switchedOn(svc *access.Service) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !svc.Enabled() {
				refuse(w, r, access.ErrOff, false)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// authorize finds the operation, checks the credential and then its scopes.
// A request matching no operation is answered here, so a disagreement
// between this router and chi can never skip the check.
func authorize(spec *openapi3.T, scopes map[string][]string, svc *access.Service) (func(http.Handler) http.Handler, error) {
	router, err := gorillamux.NewRouter(spec)
	if err != nil {
		return nil, fmt.Errorf("public openapi router: %w", err)
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			route, _, err := router.FindRoute(r)
			if errors.Is(err, routers.ErrMethodNotAllowed) {
				methodNotAllowed.write(w, r)
				return
			}
			if err != nil {
				notFound.write(w, r)
				return
			}
			need, ok := scopes[route.Operation.OperationID]
			if !ok { // ParseScopes saw every operation
				internal.write(w, r)
				return
			}
			if slices.Contains(need, scopePublic) {
				next.ServeHTTP(w, r)
				return
			}
			token := bearer(r)
			g, err := svc.Authenticate(r.Context(), token)
			if err != nil {
				if !refuse(w, r, err, token != "") {
					slog.ErrorContext(r.Context(), "checking a credential failed", "err", err)
					internal.write(w, r)
				}
				return
			}
			if !g.Allows(need) {
				refuseScope(w, r, need)
				return
			}
			next.ServeHTTP(w, r.WithContext(access.WithGrant(r.Context(), g)))
		})
	}, nil
}

// bearer is the request's credential, "" when there is none. Only the
// Authorization header counts: query strings end up in logs.
func bearer(r *http.Request) string {
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(token)
}

func limitBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
		next.ServeHTTP(w, r)
	})
}

// rejectRequest answers a request the OpenAPI validator refused, naming the
// field or parameter that broke the contract. What was sent stays out of the
// log: it is someone's shopping list.
func rejectRequest(ctx context.Context, err error, w http.ResponseWriter, r *http.Request, opts nethttpmiddleware.ErrorHandlerOpts) {
	f := badRequest
	var (
		tooBig *http.MaxBytesError
		schema *openapi3.SchemaError
		reason any = err
	)
	if errors.As(err, &schema) {
		f.detail = contractBreach(err, schema)
		reason = f.detail
	}
	switch {
	case errors.As(err, &tooBig):
		f = tooLarge
	case schema != nil && (schema.SchemaField == "maxItems" || schema.SchemaField == "maxLength"):
		f.status, f.code, f.say = tooLarge.status, tooLarge.code, tooLarge.say
	case opts.StatusCode == http.StatusNotFound:
		f = notFound
	case errors.Is(err, routers.ErrMethodNotAllowed):
		f = methodNotAllowed
	}
	slog.InfoContext(ctx, "request rejected", "method", r.Method, "path", r.URL.Path, "status", f.status, "err", reason)
	f.write(w, r)
}

// contractBreach is where in the request schema failed and how: "items/0/amount: value must be a string".
func contractBreach(err error, schema *openapi3.SchemaError) string {
	where := strings.Join(schema.JSONPointer(), "/")
	var re *openapi3filter.RequestError
	if errors.As(err, &re) && re.Parameter != nil {
		where = re.Parameter.Name
	}
	how := schema.Reason
	// Parameters go through another validator, which wraps its reason.
	if _, after, ok := strings.Cut(how, "- at '': "); ok {
		how = after
	}
	return strings.TrimPrefix(where+": "+how, ": ")
}
