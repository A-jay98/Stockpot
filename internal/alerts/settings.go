// Package alerts creates the expiry digests shown in the in-app inbox.
package alerts

import (
	"fmt"
	"regexp"
	"time"
	_ "time/tzdata" // the digest's zone must resolve inside the confined (chroot) service

	"github.com/a-jay98/stockpot/internal/settings"
)

// Location is the zone digests are evaluated in.
const Location = "America/Toronto"

var timePattern = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)

func validTime(s string) error {
	if !timePattern.MatchString(s) {
		return fmt.Errorf("expected HH:MM (24 h)")
	}
	return nil
}

// Settings, edited on Admin → Settings. Users may override the lead days
// and digest time for themselves (Settings → Notifications).
var (
	FlagEnabled = settings.Define(settings.Def[bool]{
		Key:         "flag.alerts",
		Default:     true,
		Description: "Create expiry digests in the in-app inbox.",
	})
	SettingLeadDays = settings.Define(settings.Def[int]{
		Key:         "alerts.lead_days",
		Default:     2,
		Description: "Default number of days ahead an item counts as expiring soon.",
		Validate:    settings.Between(0, 30),
	})
	SettingDigestTime = settings.Define(settings.Def[string]{
		Key:         "alerts.digest_time",
		Default:     "08:00",
		Description: "Default time of the daily digest, HH:MM in " + Location + ".",
		Validate:    validTime,
	})
	SettingNotificationDays = settings.Define(settings.Def[int]{
		Key:         "retention.notification_days",
		Default:     90,
		Description: "Days to keep inbox notifications.",
		Validate:    settings.Between(7, 3650),
	})
)

func location() *time.Location {
	loc, err := time.LoadLocation(Location)
	if err != nil {
		return time.UTC
	}
	return loc
}
