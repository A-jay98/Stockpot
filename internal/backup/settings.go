package backup

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // the schedule's zone must resolve inside the confined (chroot) service

	"github.com/a-jay98/stockpot/internal/settings"
)

// Location is the zone of the nightly schedule.
const Location = "America/Toronto"

var timePattern = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)

// Settings, edited on Admin → Settings (and summarised on Admin → Backups).
var (
	SettingTime = settings.Define(settings.Def[string]{
		Key:         "backup.time",
		Default:     "03:30",
		Description: "Time of the nightly backup, HH:MM in " + Location + ".",
		Validate: func(s string) error {
			if !timePattern.MatchString(s) {
				return fmt.Errorf("expected HH:MM (24 h)")
			}
			return nil
		},
	})
	FlagEnabled = settings.Define(settings.Def[bool]{
		Key:         "flag.backups",
		Description: "Run the nightly backup. Needs a sealpost spool (STOCKPOT_BACKUP_SPOOL_DIR).",
	})
	SettingRunRetentionDays = settings.Define(settings.Def[int]{
		Key:         "retention.backup_run_days",
		Default:     365,
		Validate:    settings.Between(30, 3650),
		Description: "Days to keep backup run records.",
	})
)

// NextRun is the first scheduled time strictly after t.
func NextRun(hhmm string, t time.Time) time.Time {
	loc, err := time.LoadLocation(Location)
	if err != nil {
		loc = time.UTC
	}
	h, m := 3, 30
	if parts := strings.Split(hhmm, ":"); len(parts) == 2 && timePattern.MatchString(hhmm) {
		h, _ = strconv.Atoi(parts[0])
		m, _ = strconv.Atoi(parts[1])
	}
	lt := t.In(loc)
	next := time.Date(lt.Year(), lt.Month(), lt.Day(), h, m, 0, 0, loc)
	for !next.After(t) {
		next = time.Date(next.Year(), next.Month(), next.Day()+1, h, m, 0, 0, loc)
	}
	return next
}
