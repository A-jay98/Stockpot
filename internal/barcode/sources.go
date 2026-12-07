package barcode

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/a-jay98/stockpot/internal/settings"
)

// Source names in barcode.sources.
const (
	SourceNameOpenFacts = "openfacts"
	SourceNameUPCItemDB = "upcitemdb"
)

// ErrPartialMiss is returned when some sources said not found, others were rate limited or
// failed. Cached as not found for a day only.
var ErrPartialMiss = errors.New("not found by the sources that answered")

// Chain asks each source named in barcode.sources in order until one knows
// the code. A miss everywhere is not found; a miss where some source failed
// or was rate limited is ErrPartialMiss when another source answered, else
// that failure (so the miss isn't cached for 30 days before every source
// had its say).
type Chain struct {
	Settings *settings.Store
	Sources  map[string]Fetcher
}

// Get implements Fetcher.
func (c Chain) Get(ctx context.Context, gtin string) (Product, bool, error) {
	var failed error
	answered := false
	for _, name := range SourceNames(SettingSources.Get(c.Settings)) {
		f := c.Sources[name]
		if f == nil {
			continue
		}
		p, found, err := f.Get(ctx, gtin)
		switch {
		case err == nil && found:
			return p, true, nil
		case err == nil:
			answered = true
		case errors.Is(err, ErrRateLimited):
			if failed == nil || !errors.Is(failed, ErrRateLimited) {
				failed = err
			}
		case err != nil:
			if failed == nil {
				failed = err
			}
		}
	}
	if failed != nil && answered {
		return Product{}, false, fmt.Errorf("%w: %v", ErrPartialMiss, failed) //nolint:errorlint // one sentinel to branch on
	}
	return Product{}, false, failed
}

// SourceNames splits a barcode.sources value: known names, in order, once.
func SourceNames(v string) []string {
	var out []string
	for s := range strings.SplitSeq(v, ",") {
		s = strings.TrimSpace(strings.ToLower(s))
		if (s == SourceNameOpenFacts || s == SourceNameUPCItemDB) && !slices.Contains(out, s) {
			out = append(out, s)
		}
	}
	return out
}

func validSources(v string) error {
	for s := range strings.SplitSeq(v, ",") {
		if s = strings.TrimSpace(strings.ToLower(s)); s != "" && s != SourceNameOpenFacts && s != SourceNameUPCItemDB {
			return fmt.Errorf("unknown source %q (use %s, %s)", s, SourceNameOpenFacts, SourceNameUPCItemDB)
		}
	}
	return nil
}
