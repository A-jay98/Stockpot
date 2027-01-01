package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/a-jay98/stockpot/internal/access"
	"github.com/a-jay98/stockpot/internal/admin"
	"github.com/a-jay98/stockpot/internal/buildinfo"
	"github.com/a-jay98/stockpot/internal/identity"
)

// Pinger is a dependency the health check probes, e.g. the database pool.
type Pinger interface {
	Ping(ctx context.Context) error
}

// Deps are the services the API is built on. Each feature adds its own.
type Deps struct {
	// Checks are probed by /api/health, keyed by the name reported to the client.
	Checks map[string]Pinger
	// Admin serves /api/v1/admin/*.
	Admin *admin.Service
	// Identity serves sign-in, the account, invites and admin users.
	Identity *identity.Service
	// LLM is the LLM gateway (/api/v1/admin/llm/*); nil answers its
	// endpoints with 503 llm_unavailable.
	LLM LLMGateway
	// Commands and Sync serve /api/v1/commands and /api/v1/sync*.
	Commands CommandApplier
	Sync     Syncer
	// Backups serves /api/v1/admin/backups; nil answers 503.
	Backups BackupAdmin
	// FoodRules serves /api/v1/food-rules and the admin view.
	FoodRules FoodRuleService
	// Enrich serves /api/v1/admin/catalog; nil answers 503.
	Enrich CatalogEnricher
	// Matcher serves /api/v1/catalog/match.
	Matcher CatalogMatcher
	// Alerts serves /api/v1/notifications*; nil answers 503.
	Alerts Alerts
	// Reports serves /api/v1/reports and the admin report and defaults pages.
	Reports ReportService
	// Blobs serves /api/v1/blobs*.
	Blobs BlobService
	// Photos serves /api/v1/admin/photos*; nil answers 503.
	Photos PhotoCleaner
	// Chat serves /api/v1/recipes/{id}/chat*.
	Chat RecipeChatService
	// Imports serves /api/v1/admin/recipes*; nil answers 503.
	Imports RecipeImports
	// Recipes serves the recipe LLM helpers (swaps, ideas); nil answers 503 llm_unavailable.
	Recipes RecipeAssistant
	// Public serves public recipes (/api/v1/public-recipes*, /api/v1/recipes/{id}/public).
	// Meals serves the meal planning LLM helpers; nil answers 503 llm_unavailable.
	Meals  MealAssistant
	Public PublicRecipes
	// Discover serves recipes offered from free sources (/api/v1/discover*, /api/v1/admin/discover*).
	Discover Discover
	// Barcodes serves /api/v1/barcodes/{code} and /api/v1/admin/barcodes.
	Barcodes BarcodeService
	// QuickAdd serves /api/v1/capture/{options,parse-text,transcribe}; nil
	// answers 503 llm_unavailable (and no voice).
	QuickAdd QuickAdd
	// Receipts serves /api/v1/admin/capture*; nil answers 503.
	Receipts ReceiptAdmin
	// MealPlanning reads flag.meal_planning; nil is off.
	MealPlanning func() bool
	// Access serves /api/v1/me/api-access*, /api/v1/me/api-keys and
	// /api/v1/admin/api-access*.
	Access *access.Service
}

// Server implements StrictServerInterface. Handlers live in one file per
// feature area (admin.go, identity.go, …).
type Server struct {
	checks    map[string]Pinger
	admin     *admin.Service
	identity  *identity.Service
	llm       LLMGateway
	commands  CommandApplier
	sync      Syncer
	backups   BackupAdmin
	enrich    CatalogEnricher
	matcher   CatalogMatcher
	alerts    Alerts
	foodRules FoodRuleService
	reports   ReportService
	blobs     BlobService
	photos    PhotoCleaner
	chat      RecipeChatService
	imports   RecipeImports
	recipes   RecipeAssistant
	meals     MealAssistant
	public    PublicRecipes
	discover  Discover
	barcodes  BarcodeService
	quickAdd  QuickAdd
	receipts  ReceiptAdmin
	access    *access.Service
	now       func() time.Time

	mealPlanning func() bool
}

var _ StrictServerInterface = (*Server)(nil)

// NewServer returns the API implementation.
func NewServer(d Deps) *Server {
	return &Server{
		checks: d.Checks, admin: d.Admin, identity: d.Identity, llm: d.LLM,
		commands: d.Commands, sync: d.Sync, backups: d.Backups, enrich: d.Enrich, matcher: d.Matcher, alerts: d.Alerts, foodRules: d.FoodRules, blobs: d.Blobs, photos: d.Photos, chat: d.Chat, imports: d.Imports, reports: d.Reports, recipes: d.Recipes, meals: d.Meals, public: d.Public, discover: d.Discover, barcodes: d.Barcodes, receipts: d.Receipts, quickAdd: d.QuickAdd, now: time.Now,
		mealPlanning: d.MealPlanning,
		access:       d.Access,
	}
}

// healthTimeout bounds each dependency probe; the deploy step polls often.
const healthTimeout = 2 * time.Second

// GetHealth reports the build and whether every dependency answers.
func (s *Server) GetHealth(ctx context.Context, _ GetHealthRequestObject) (GetHealthResponseObject, error) {
	bi := buildinfo.Get()
	h := Health{
		Status:  HealthStatusOk,
		Version: bi.Version,
		Commit:  bi.Commit,
		BuiltAt: bi.BuiltAt,
		Checks:  make(map[string]string, len(s.checks)),
	}
	for name, p := range s.checks {
		pctx, cancel := context.WithTimeout(ctx, healthTimeout)
		err := p.Ping(pctx)
		cancel()
		if err != nil {
			// /api/health is public; the cause (paths, roles, SQL) stays in the log.
			slog.WarnContext(ctx, "health check failed", "check", name, "err", err)
			h.Status = HealthStatusDegraded
			h.Checks[name] = "unavailable"
			continue
		}
		h.Checks[name] = "ok"
	}
	if h.Status != HealthStatusOk {
		return GetHealth503JSONResponse(h), nil
	}
	return GetHealth200JSONResponse(h), nil
}

// GetMeta reports the contract version, build and server clock.
func (s *Server) GetMeta(context.Context, GetMetaRequestObject) (GetMetaResponseObject, error) {
	bi := buildinfo.Get()
	version, err := contractVersion()
	if err != nil {
		return nil, err
	}
	signIn := SignInInfo{}
	if s.identity != nil {
		signIn.Configured = s.identity.SignInConfigured()
		signIn.SignupConfigured = s.identity.SignupConfigured()
		if u := s.identity.AccountURL(); u != "" {
			signIn.AccountUrl = &u
		}
	}
	return GetMeta200JSONResponse(Meta{
		Version:    version,
		Tag:        bi.Version,
		Commit:     bi.Commit,
		ServerTime: s.now().UTC(),
		SignIn:     signIn,
	}), nil
}

// contractVersion is info.version of the embedded spec, decoded once.
var contractVersion = sync.OnceValues(func() (string, error) {
	spec, err := GetSpec()
	if err != nil {
		return "", err
	}
	return spec.Info.Version, nil
})

// errNotWired answers endpoints whose service was not configured (tests).
var errNotWired = errors.New("service not configured")
