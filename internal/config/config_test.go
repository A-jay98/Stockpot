package config

import (
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testKey = "0123456789abcdef0123456789abcdef"

func lookupMap(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
}

func TestLoadProduction(t *testing.T) {
	dir := t.TempDir()
	keyFile := filepath.Join(dir, "secret-key")
	clientSecretFile := filepath.Join(dir, "oidc-client-secret")
	apiKeyFile := filepath.Join(dir, "pocketid-api-key")
	if err := os.WriteFile(keyFile, []byte(testKey+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(clientSecretFile, []byte("client-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(apiKeyFile, []byte("api-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadFrom(lookupMap(map[string]string{
		"STOCKPOT_DATABASE_URL":            "host=/run/postgresql user=stockpot dbname=stockpot",
		"STOCKPOT_PUBLIC_URL":              "https://stockpot.jamadi.me/",
		"STOCKPOT_SECRET_KEY_FILE":         keyFile,
		"STOCKPOT_OIDC_ISSUER":             "https://id.jamadi.me/",
		"STOCKPOT_OIDC_CLIENT_ID":          "client-id",
		"STOCKPOT_OIDC_CLIENT_SECRET_FILE": clientSecretFile,
		"STOCKPOT_POCKETID_API_KEY_FILE":   apiKeyFile,
		"STOCKPOT_POCKETID_USERS_GROUP_ID": "group-id",
		"STOCKPOT_LOG_LEVEL":               "warn",
		"STATE_DIRECTORY":                  "/var/lib/stockpot:/var/lib/other",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.PublicURL.String(); got != "https://stockpot.jamadi.me" {
		t.Errorf("PublicURL = %q", got)
	}
	if string(cfg.SecretKey) != testKey {
		t.Errorf("SecretKey = %q (trailing newline must be trimmed)", cfg.SecretKey)
	}
	want := OIDC{
		Issuer: "https://id.jamadi.me", ClientID: "client-id", ClientSecret: "client-secret", APIKey: "api-key",
		UsersGroup: DefaultUsersGroup, AdminsGroup: DefaultAdminsGroup, UsersGroupID: "group-id",
	}
	if cfg.OIDC != want {
		t.Errorf("OIDC = %+v", cfg.OIDC)
	}
	if cfg.LogLevel != slog.LevelWarn {
		t.Errorf("LogLevel = %v", cfg.LogLevel)
	}
	if cfg.BlobDir != "/var/lib/stockpot/blobs" {
		t.Errorf("BlobDir = %q", cfg.BlobDir)
	}
	if cfg.Listen != "" {
		t.Errorf("Listen = %q, want empty", cfg.Listen)
	}
}

func TestLoadDevDefaults(t *testing.T) {
	cfg, err := LoadFrom(lookupMap(map[string]string{"STOCKPOT_SECRET_KEY": testKey, "STOCKPOT_LISTEN": "127.0.0.1:8080"}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PublicURL.String() != "http://localhost:5173" || cfg.BlobDir != filepath.Join(".data", "blobs") || cfg.LogLevel != slog.LevelInfo {
		t.Errorf("defaults: %+v", cfg)
	}
	if cfg.OIDC.Issuer != "" || cfg.OIDC.UsersGroup != DefaultUsersGroup || cfg.OIDC.AdminsGroup != DefaultAdminsGroup {
		t.Errorf("OIDC defaults: %+v", cfg.OIDC)
	}
}

func TestLoadOIDCProblems(t *testing.T) {
	base := map[string]string{"STOCKPOT_SECRET_KEY": testKey, "STOCKPOT_LISTEN": "127.0.0.1:8080"}
	with := func(extra map[string]string) error {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		for k, v := range extra {
			m[k] = v
		}
		_, err := LoadFrom(lookupMap(m))
		return err
	}
	for name, tc := range map[string]struct {
		env  map[string]string
		want []string
	}{
		"client without issuer": {map[string]string{"STOCKPOT_OIDC_CLIENT_ID": "x"}, []string{"STOCKPOT_OIDC_ISSUER is required"}},
		"issuer without client": {map[string]string{"STOCKPOT_OIDC_ISSUER": "https://id.test"}, []string{"STOCKPOT_OIDC_CLIENT_ID is required", "STOCKPOT_OIDC_CLIENT_SECRET_FILE is required"}},
		"issuer not an origin":  {map[string]string{"STOCKPOT_OIDC_ISSUER": "https://id.test/x", "STOCKPOT_OIDC_CLIENT_ID": "x", "STOCKPOT_OIDC_CLIENT_SECRET": "y"}, []string{"STOCKPOT_OIDC_ISSUER:"}},
		"api key without group": {map[string]string{"STOCKPOT_OIDC_ISSUER": "https://id.test", "STOCKPOT_OIDC_CLIENT_ID": "x", "STOCKPOT_OIDC_CLIENT_SECRET": "y", "STOCKPOT_POCKETID_API_KEY": "k"}, []string{"STOCKPOT_POCKETID_USERS_GROUP_ID is required"}},
		"same groups":           {map[string]string{"STOCKPOT_OIDC_ISSUER": "https://id.test", "STOCKPOT_OIDC_CLIENT_ID": "x", "STOCKPOT_OIDC_CLIENT_SECRET": "y", "STOCKPOT_OIDC_USERS_GROUP": "a", "STOCKPOT_OIDC_ADMINS_GROUP": "a"}, []string{"must differ"}},
	} {
		err := with(tc.env)
		for _, want := range tc.want {
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("%s: err = %v, want %q", name, err, want)
			}
		}
	}
	if err := with(map[string]string{"STOCKPOT_OIDC_ISSUER": "https://id.test", "STOCKPOT_OIDC_CLIENT_ID": "x", "STOCKPOT_OIDC_CLIENT_SECRET": "y"}); err != nil {
		t.Errorf("minimal OIDC: %v", err)
	}
}

func TestLoadReportsEveryProblem(t *testing.T) {
	_, err := LoadFrom(lookupMap(map[string]string{
		"STOCKPOT_PUBLIC_URL":              "stockpot.jamadi.me",
		"STOCKPOT_SECRET_KEY":              "short",
		"STOCKPOT_OIDC_CLIENT_SECRET":      "a",
		"STOCKPOT_OIDC_CLIENT_SECRET_FILE": "/nonexistent",
		"STOCKPOT_LOG_LEVEL":               "loud",
	}))
	if err == nil {
		t.Fatal("want an error")
	}
	for _, want := range []string{"STOCKPOT_PUBLIC_URL", "at least 32", "not both", "STOCKPOT_LOG_LEVEL"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error lacks %q:\n%v", want, err)
		}
	}
}

func TestLoadRequires(t *testing.T) {
	_, err := LoadFrom(lookupMap(nil))
	for _, want := range []string{"STOCKPOT_SECRET_KEY_FILE is required", "STOCKPOT_PUBLIC_URL is required"} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("err = %v, want %q", err, want)
		}
	}
}

func TestPublicURLDropsDefaultPort(t *testing.T) {
	for raw, want := range map[string]string{
		"https://Stockpot.Jamadi.me:443": "https://stockpot.jamadi.me",
		"http://localhost:80":            "http://localhost",
		"http://localhost:5173":          "http://localhost:5173",
		"https://[::1]:443":              "https://[::1]",
	} {
		u, err := parseOrigin(raw)
		if err != nil || u.String() != want {
			t.Errorf("parseOrigin(%q) = %v, %v; want %s", raw, u, err, want)
		}
	}
}

func TestLoadUnreadableSecretFile(t *testing.T) {
	_, err := LoadFrom(lookupMap(map[string]string{"STOCKPOT_SECRET_KEY_FILE": filepath.Join(t.TempDir(), "missing")}))
	if err == nil || !strings.Contains(err.Error(), "STOCKPOT_SECRET_KEY_FILE") {
		t.Fatalf("err = %v", err)
	}
}

func TestPublicURLMustBeOrigin(t *testing.T) {
	for _, raw := range []string{"https://x.test/app", "ftp://x.test", "https://u:p@x.test", "/relative"} {
		if _, err := parseOrigin(raw); err == nil {
			t.Errorf("parseOrigin(%q): want error", raw)
		}
	}
}
