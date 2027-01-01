package access

import (
	"context"
	"net/netip"
	"sync"
	"time"

	"github.com/a-jay98/stockpot/internal/reqctx"
)

// limiter counts events per key in one-minute windows, in memory: there is
// one server process.
type limiter struct {
	now func() time.Time

	mu      sync.Mutex
	windows map[string]window
	pruned  time.Time
}

type window struct {
	start time.Time
	n     int
}

const limitWindow = time.Minute

func newLimiter(now func() time.Time) *limiter {
	return &limiter{now: now, windows: map[string]window{}}
}

// take counts one event and reports whether it is within limit, or else how
// long until the next one is.
func (l *limiter) take(key string, limit int) (time.Duration, bool) { return l.check(key, limit, 1) }

// peek is take without counting.
func (l *limiter) peek(key string, limit int) (time.Duration, bool) { return l.check(key, limit, 0) }

func (l *limiter) check(key string, limit, add int) (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if now.Sub(l.pruned) >= limitWindow {
		for k, w := range l.windows {
			if now.Sub(w.start) >= limitWindow {
				delete(l.windows, k)
			}
		}
		l.pruned = now
	}
	w, ok := l.windows[key]
	if !ok || now.Sub(w.start) >= limitWindow {
		w = window{start: now}
	}
	if w.n >= limit {
		return w.start.Add(limitWindow).Sub(now), false
	}
	if add > 0 {
		w.n += add
		l.windows[key] = w
	}
	return 0, true
}

// addressOf is the client's address as the failure limit counts it: an IPv6
// caller owns a whole /64.
func addressOf(ctx context.Context) string {
	info := reqctx.From(ctx)
	if info == nil {
		return ""
	}
	ip, err := netip.ParseAddr(info.ClientIP)
	if err != nil {
		return ""
	}
	if ip = ip.Unmap(); ip.Is6() {
		if p, err := ip.Prefix(64); err == nil {
			return p.String()
		}
	}
	return ip.String()
}
