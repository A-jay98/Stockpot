package access

import (
	"errors"
	"net/url"
	"strings"

	"github.com/a-jay98/stockpot/internal/settings"
)

// Settings and flags, edited in the admin panel.
var (
	FlagPublicAPI = settings.Define(settings.Def[bool]{
		Key:         "flag.public_api",
		Default:     false,
		Description: "Public API: connected apps and keys can use the List and the Kitchen. Off: every app and key stops, and Connected apps is hidden.",
	})
	FlagStaticKeys = settings.Define(settings.Def[bool]{
		Key:         "flag.static_keys",
		Default:     true,
		Description: "Static keys for the public API, for things that can't sign in with J ID. Off: no key works and none can be made.",
	})
	SettingScriptClientID = settings.Define(settings.Def[string]{
		Key:         "api.script_client_id",
		Validate:    validClientID,
		Description: "Client ID of the public J ID app that everyone's scripts sign in with (device code). Empty: Connected apps says it isn't set up.",
	})
	SettingSiriShortcutURL = settings.Define(settings.Def[string]{
		Key:         "api.siri_shortcut_url",
		Validate:    validShortcutURL,
		Description: "iCloud link of the Siri Shortcut that adds to the List (https://www.icloud.com/shortcuts/…). Empty: Add with Siri is hidden.",
	})
	SettingRequestsPerMinute = settings.Define(settings.Def[int]{
		Key:         "api.requests_per_minute",
		Default:     60,
		Validate:    settings.Between(1, 6000),
		Description: "Public API requests one app or key may make a minute.",
	})
)

func validClientID(s string) error {
	if len(s) > 255 || strings.ContainsAny(s, " \t\r\n") {
		return errors.New("must be a client ID: at most 255 characters, no spaces")
	}
	return nil
}

func validShortcutURL(s string) error {
	if s == "" {
		return nil
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.Host != "www.icloud.com" || u.User != nil ||
		!strings.HasPrefix(u.Path, "/shortcuts/") || len(u.Path) == len("/shortcuts/") {
		return errors.New("must be a link that starts with https://www.icloud.com/shortcuts/")
	}
	return nil
}
