package backup

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/telegram"
)

// ChannelStatus is the result of checking the bot.
type ChannelStatus struct {
	Status      string // ok | not_configured | error
	BotUsername string
	Detail      string
}

// Status is what Admin → Backups shows.
type Status struct {
	Enabled, Configured bool
	Time, Timezone      string
	NextRunAt           *time.Time
	Keep                int
	HasToken            bool
	ChatID              string
	HasRecipient        bool
	Recipient           string
	Channel             ChannelStatus
	// Sealpost: backups are also written to the sealpost spool.
	Sealpost bool
	Runs     []Run
}

// Status gathers the page. The bot is checked live (getMe, 5 s timeout).
func (s *Service) Status(ctx context.Context) (Status, error) {
	st := Status{
		Enabled:      FlagEnabled.Get(s.d.Settings),
		Configured:   s.Configured(),
		Time:         SettingTime.Get(s.d.Settings),
		Timezone:     Location,
		Keep:         SettingKeep.Get(s.d.Settings),
		HasToken:     telegram.SettingBotToken.Get(s.d.Settings) != "",
		ChatID:       SettingChatID.Get(s.d.Settings),
		Recipient:    SettingAgeRecipient.Get(s.d.Settings),
		HasRecipient: SettingAgeRecipient.Get(s.d.Settings) != "",
		Sealpost:     s.d.SpoolDir != "",
	}
	if st.Enabled {
		n := NextRun(st.Time, s.d.Now())
		st.NextRunAt = &n
	}
	err := s.syncShipping(ctx)
	if err != nil {
		return st, err
	}
	if st.Runs, err = recentRuns(ctx, s.d.Pool, 30); err != nil {
		return st, err
	}
	switch {
	case !st.HasToken:
		st.Channel = ChannelStatus{Status: "not_configured", Detail: "No bot token set (telegram.bot_token)."}
	case st.ChatID == "":
		st.Channel = ChannelStatus{Status: "not_configured", Detail: "No chat id set (backup.telegram_chat_id)."}
	default:
		st.Channel = s.checkBot(ctx, telegram.SettingBotToken.Get(s.d.Settings)+"|"+st.ChatID)
	}
	return st, nil
}

// channelCacheTTL spares Telegram (and the page) a getMe per poll.
const channelCacheTTL = time.Minute

// checkBot runs getMe, cached for a minute per token and chat.
func (s *Service) checkBot(ctx context.Context, key string) ChannelStatus {
	s.mu.Lock()
	c := s.chanCache
	s.mu.Unlock()
	if c.key == key && s.d.Now().Sub(c.at) < channelCacheTTL {
		return c.status
	}
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var st ChannelStatus
	if u, err := s.d.Telegram.GetMe(cctx); err != nil {
		st = ChannelStatus{Status: "error", Detail: err.Error()}
	} else {
		st = ChannelStatus{Status: "ok", BotUsername: u.Username}
	}
	s.mu.Lock()
	s.chanCache = channelCache{key: key, at: s.d.Now(), status: st}
	s.mu.Unlock()
	return st
}

type channelCache struct {
	key    string
	at     time.Time
	status ChannelStatus
}

// TestChannel posts a message to the backup channel, proving the bot may
// write there. A *telegram.Error carries Telegram's reason.
func (s *Service) TestChannel(ctx context.Context) error {
	chat := SettingChatID.Get(s.d.Settings)
	if chat == "" || telegram.SettingBotToken.Get(s.d.Settings) == "" {
		return ErrNotConfigured
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := s.d.Telegram.SendMessage(cctx, telegram.ChatID(chat), "Stockpot: test message. Backups will be posted here.")
	return err
}

// Health is the overview's backup tile.
type Health struct {
	Enabled bool
	LastOK  *time.Time
	// LastStatus and LastError describe the newest run.
	LastStatus string
	LastError  string
	// Stale: enabled, but the newest run failed or no run succeeded in 36 h.
	Stale bool
}

const staleAfter = 36 * time.Hour

// Health summarises backup health for the overview. With two destinations it
// reports the first stale one, so neither can hide behind the other.
func (s *Service) Health(ctx context.Context) (Health, error) {
	h := Health{Enabled: FlagEnabled.Get(s.d.Settings)}
	if err := s.syncShipping(ctx); err != nil {
		return h, err
	}
	runs, err := recentRuns(ctx, s.d.Pool, 50)
	if err != nil {
		return h, err
	}
	var dests []string
	if s.d.SpoolDir != "" {
		dests = append(dests, DestinationSealpost)
	}
	if _, err := s.target(); err == nil || s.d.SpoolDir == "" {
		dests = append(dests, DestinationTelegram)
	}
	for i, d := range dests {
		if dh := s.health(h.Enabled, runs, d); i == 0 || dh.Stale {
			h = dh
		}
		if h.Stale {
			break
		}
	}
	return h, nil
}

func (s *Service) health(enabled bool, runs []Run, destination string) Health {
	h := Health{Enabled: enabled}
	last, lastOK := lastRuns(runs, destination)
	if last != nil {
		h.LastStatus = last.Status
		if last.Error != nil {
			h.LastError = *last.Error
		}
	}
	if lastOK != nil && lastOK.FinishedAt != nil {
		h.LastOK = lastOK.FinishedAt
	}
	if h.Enabled {
		h.Stale = h.LastStatus == "failed" || h.LastOK == nil || s.d.Now().Sub(*h.LastOK) > staleAfter
	}
	return h
}

// Sweepers prune old run records (the retention job).
func Sweepers(pool *pgxpool.Pool) []jobs.Sweeper {
	return []jobs.Sweeper{{
		Name: "backup_run",
		Days: SettingRunRetentionDays,
		Sweep: func(ctx context.Context, before time.Time) (int64, error) {
			tag, err := pool.Exec(ctx, `DELETE FROM backup_run WHERE started_at < $1 AND status <> 'running'`, before)
			return tag.RowsAffected(), err
		},
	}}
}
