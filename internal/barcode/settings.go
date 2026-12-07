package barcode

import (
	"fmt"
	"net/url"

	"github.com/a-jay98/stockpot/internal/settings"
)

// Settings, edited on Admin → Settings.
var (
	FlagLookup = settings.Define(settings.Def[bool]{
		Key:         "flag.barcode_lookup",
		Default:     true,
		Description: "Look up scanned barcodes the household doesn't know in the online product databases (barcode.sources).",
	})
	SettingOFFBaseURL = settings.Define(settings.Def[string]{
		Key:         "barcode.off_base_url",
		Default:     "https://world.openfoodfacts.org",
		Validate:    validBaseURL,
		Description: "Open Food Facts API origin (no key needed). Lookups ask for every product type, so beauty, pet food and household products (Open Beauty/Pet Food/Products Facts) come through it too.",
	})
	SettingSources = settings.Define(settings.Def[string]{
		Key:         "barcode.sources",
		Default:     "openfacts,upcitemdb",
		Validate:    validSources,
		Description: "Online barcode databases to ask, in order, comma separated: openfacts (Open Food/Beauty/Pet Food/Products Facts, free) and upcitemdb (UPCitemdb: retail goods, free trial 100 lookups a day; set barcode.upcitemdb_key for a paid plan). Empty: no online lookups.",
	})
	SettingUPCItemDBKey = settings.Define(settings.Def[string]{
		Key:         "barcode.upcitemdb_key",
		Secret:      true,
		Description: "UPCitemdb API key (DEV/PRO plan). Empty uses the free trial endpoint.",
	})
	SettingRetentionDays = settings.Define(settings.Def[int]{
		Key:         "retention.barcode_lookup_days",
		Default:     30,
		Validate:    settings.Between(1, 365),
		Description: "Days to keep the barcode lookup log (Admin → Capture hit rate).",
	})
)

func validBaseURL(s string) error {
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return fmt.Errorf("must be an http(s) origin like https://world.openfoodfacts.org")
	}
	return nil
}
