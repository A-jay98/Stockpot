// Package config reads the bootstrap settings: the few things the process
// needs before it can reach its database, or that must never live in it.
// Everything else is a runtime setting stored in the database and edited in
// the admin panel (see internal/settings).
package config

import (
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// MinSecretKeyBytes is the least key material accepted for the secret key.
// The value is fed through HKDF, so any encoding (raw, base64, hex) works.
const MinSecretKeyBytes = 32

// Config is the bootstrap configuration, from STOCKPOT_* environment variables.
type Config struct {
	// DatabaseURL is a libpq connection string or URL. Empty: the PG*
	// variables decide (as in development).
	DatabaseURL string
	// Listen is the TCP address used when systemd passes no socket (dev).
	// Empty: a socket must be passed, so a broken unit fails loudly instead
	// of quietly binding a port.
	Listen string
	// PublicURL is the origin users reach the app at, e.g.
	// https://stockpot.jamadi.me. CSRF checks and the sign-in callback are bound to it.
	PublicURL *url.URL
	// SecretKey encrypts secret runtime settings. Required.
	SecretKey []byte
	// OIDC is the Pocket ID client. Zero (no issuer): sign-in shows "not
	// configured" instead of failing.
	OIDC OIDC
	// LogLevel is the level used until the runtime setting log.level loads.
	LogLevel slog.Level
	// BlobDir holds uploaded files (receipt photos, …).
	BlobDir string
	// BackupSpoolDir is this app's sealpost job directory: each backup is
	// written there for sealpost to encrypt and ship. Empty: no backups.
	BackupSpoolDir string
}

// OIDC configures sign-in with Pocket ID.
type OIDC struct {
	// Issuer is Pocket ID's origin, e.g. https://id.jamadi.me.
	Issuer       string
	ClientID     string
	ClientSecret string
	// APIKey (only the "signup links" permission) lets invites mint signup
	// links for people without an account. Optional.
	APIKey string
	// UsersGroup and AdminsGroup are the group names checked in the ID
	// token. UsersGroupID is the users group's id, given to signup links.
	UsersGroup   string
	AdminsGroup  string
	UsersGroupID string
}

// Default Pocket ID group names.
const (
	DefaultUsersGroup  = "stockpot_users"
	DefaultAdminsGroup = "stockpot_admins"
)

// Load reads the configuration from the process environment.
func Load() (Config, error) { return LoadFrom(os.LookupEnv) }

// LoadFrom reads the configuration through lookup (os.LookupEnv in
// production). It reports every problem at once, so a misconfigured unit is
// fixed in one round.
func LoadFrom(lookup func(string) (string, bool)) (Config, error) {
	env := func(key string) string {
		v, _ := lookup(key)
		return strings.TrimSpace(v)
	}
	var errs []error
	cfg := Config{
		DatabaseURL: env("STOCKPOT_DATABASE_URL"),
		Listen:      env("STOCKPOT_LISTEN"),
	}

	publicURL := env("STOCKPOT_PUBLIC_URL")
	switch {
	case publicURL == "" && cfg.Listen == "":
		// Socket-activated (production): a wrong origin would fail every
		// write with a CSRF 403, so refuse to start instead.
		errs = append(errs, errors.New("STOCKPOT_PUBLIC_URL is required (e.g. https://stockpot.jamadi.me)"))
	case publicURL == "":
		publicURL = "http://localhost:5173" // dev: the Vite server, which proxies /api
	}
	if publicURL != "" {
		u, err := parseOrigin(publicURL)
		if err != nil {
			errs = append(errs, fmt.Errorf("STOCKPOT_PUBLIC_URL: %w", err))
		}
		cfg.PublicURL = u
	}

	key, err := secret(lookup, "STOCKPOT_SECRET_KEY")
	switch {
	case err != nil:
		errs = append(errs, err)
	case len(key) == 0:
		errs = append(errs, errors.New("STOCKPOT_SECRET_KEY_FILE is required (e.g. `head -c 32 /dev/urandom | base64 > key`)"))
	case len(key) < MinSecretKeyBytes:
		errs = append(errs, fmt.Errorf("STOCKPOT_SECRET_KEY_FILE: %d bytes of key material, want at least %d", len(key), MinSecretKeyBytes))
	}
	cfg.SecretKey = key

	cfg.OIDC, errs = loadOIDC(lookup, env, errs)

	if lvl := env("STOCKPOT_LOG_LEVEL"); lvl != "" {
		if err := cfg.LogLevel.UnmarshalText([]byte(lvl)); err != nil {
			errs = append(errs, fmt.Errorf("STOCKPOT_LOG_LEVEL: %q is not debug, info, warn or error", lvl))
		}
	}

	cfg.BlobDir = blobDir(env("STATE_DIRECTORY"))
	cfg.BackupSpoolDir = env("STOCKPOT_BACKUP_SPOOL_DIR")

	if err := errors.Join(errs...); err != nil {
		return Config{}, fmt.Errorf("invalid configuration:\n%w", err)
	}
	return cfg, nil
}

// loadOIDC reads STOCKPOT_OIDC_* and STOCKPOT_POCKETID_*. With no issuer
// sign-in is simply off; with one, the client id and secret must be set,
// and an API key needs the users group's id.
func loadOIDC(lookup func(string) (string, bool), env func(string) string, errs []error) (OIDC, []error) {
	o := OIDC{
		Issuer:       env("STOCKPOT_OIDC_ISSUER"),
		ClientID:     env("STOCKPOT_OIDC_CLIENT_ID"),
		UsersGroup:   env("STOCKPOT_OIDC_USERS_GROUP"),
		AdminsGroup:  env("STOCKPOT_OIDC_ADMINS_GROUP"),
		UsersGroupID: env("STOCKPOT_POCKETID_USERS_GROUP_ID"),
	}
	if o.UsersGroup == "" {
		o.UsersGroup = DefaultUsersGroup
	}
	if o.AdminsGroup == "" {
		o.AdminsGroup = DefaultAdminsGroup
	}
	secretVal, err := secret(lookup, "STOCKPOT_OIDC_CLIENT_SECRET")
	if err != nil {
		errs = append(errs, err)
	}
	o.ClientSecret = string(secretVal)
	key, err := secret(lookup, "STOCKPOT_POCKETID_API_KEY")
	if err != nil {
		errs = append(errs, err)
	}
	o.APIKey = string(key)

	if o.Issuer == "" {
		if o.ClientID != "" || o.ClientSecret != "" || o.APIKey != "" {
			errs = append(errs, errors.New("STOCKPOT_OIDC_ISSUER is required with the other STOCKPOT_OIDC_*/STOCKPOT_POCKETID_* settings (e.g. https://id.jamadi.me)"))
		}
		return o, errs
	}
	if u, err := parseOrigin(o.Issuer); err != nil {
		errs = append(errs, fmt.Errorf("STOCKPOT_OIDC_ISSUER: %w", err))
	} else {
		o.Issuer = u.String()
	}
	if o.ClientID == "" {
		errs = append(errs, errors.New("STOCKPOT_OIDC_CLIENT_ID is required with STOCKPOT_OIDC_ISSUER"))
	}
	if o.ClientSecret == "" {
		errs = append(errs, errors.New("STOCKPOT_OIDC_CLIENT_SECRET_FILE is required with STOCKPOT_OIDC_ISSUER"))
	}
	if o.APIKey != "" && o.UsersGroupID == "" {
		errs = append(errs, errors.New("STOCKPOT_POCKETID_USERS_GROUP_ID is required with STOCKPOT_POCKETID_API_KEY_FILE (the id of the users group, from its page in Pocket ID)"))
	}
	if o.UsersGroup == o.AdminsGroup {
		errs = append(errs, errors.New("STOCKPOT_OIDC_USERS_GROUP and STOCKPOT_OIDC_ADMINS_GROUP must differ"))
	}
	return o, errs
}

// parseOrigin accepts an absolute http(s) URL with no path beyond "/".
func parseOrigin(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, err
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("%q is not an absolute http(s) URL", raw)
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return nil, fmt.Errorf("%q must be an origin (scheme://host[:port]) without path, query or credentials", raw)
	}
	host := strings.ToLower(u.Host)
	// Browsers omit the default port from Origin; so must we.
	if p := u.Port(); (u.Scheme == "https" && p == "443") || (u.Scheme == "http" && p == "80") {
		host = strings.ToLower(u.Hostname())
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
	}
	return &url.URL{Scheme: u.Scheme, Host: host}, nil
}

// secret reads NAME_FILE (a systemd credential path), or NAME itself for
// development. Setting both is an error, so there is never doubt about
// which value is live.
func secret(lookup func(string) (string, bool), name string) ([]byte, error) {
	direct, hasDirect := lookup(name)
	path, hasFile := lookup(name + "_FILE")
	hasDirect = hasDirect && direct != ""
	hasFile = hasFile && path != ""
	switch {
	case hasDirect && hasFile:
		return nil, fmt.Errorf("set %s or %s_FILE, not both", name, name)
	case hasFile:
		b, err := os.ReadFile(filepath.Clean(path))
		if err != nil {
			return nil, fmt.Errorf("%s_FILE: %w", name, err)
		}
		return []byte(strings.TrimSpace(string(b))), nil
	case hasDirect:
		return []byte(strings.TrimSpace(direct)), nil
	default:
		return nil, nil
	}
}

// blobDir picks systemd's StateDirectory (the first, if several) or a dev
// directory under the working tree.
func blobDir(stateDirectory string) string {
	if first, _, _ := strings.Cut(stateDirectory, ":"); first != "" {
		return filepath.Join(first, "blobs")
	}
	return filepath.Join(".data", "blobs")
}
