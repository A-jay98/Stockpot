package barcode

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// UPCitemdb limits: the free trial allows 100 lookups a day and 6 a minute
// per IP (https://www.upcitemdb.com/wp/docs/main/development/plan/).
const (
	upcPerMinute = 6
	upcTrialURL  = "https://api.upcitemdb.com/prod/trial/lookup"
	upcPaidURL   = "https://api.upcitemdb.com/prod/v1/lookup"
	// upcMaxPause bounds a daily-limit pause.
	upcMaxPause = 24 * time.Hour
)

// UPCItemDB reads products from UPCitemdb: a general retail database
// (household goods, North American groceries) that Open Food Facts lacks.
// Without a key it uses the free trial endpoint.
type UPCItemDB struct {
	client *http.Client
	key    func() string
	// base overrides the endpoint (tests); "" picks trial or paid by key.
	base   string
	bucket *bucket
}

// NewUPCItemDB returns a client; key gives the live API key ("" = trial).
func NewUPCItemDB(client *http.Client, key func() string, base string) *UPCItemDB {
	if client == nil {
		client = &http.Client{}
	}
	return &UPCItemDB{client: client, key: key, base: base, bucket: newBucket(upcPerMinute, time.Minute, time.Now)}
}

type upcAnswer struct {
	Code  string    `json:"code"`
	Items []upcItem `json:"items"`
}

type upcItem struct {
	Title    string   `json:"title"`
	Brand    string   `json:"brand"`
	Size     string   `json:"size"`
	Category string   `json:"category"`
	Images   []string `json:"images"`
}

// Get looks up a GTIN-14 (sent as UPC-A when it is one, else EAN-13/GTIN).
func (u *UPCItemDB) Get(ctx context.Context, gtin string) (Product, bool, error) {
	if !u.bucket.take() {
		return Product{}, false, ErrRateLimited
	}
	code := strings.TrimLeft(gtin, "0")
	switch {
	case strings.HasPrefix(gtin, "000000"): // EAN-8: sent as is
		code = gtin[6:]
	case len(code) < 12:
		code = strings.Repeat("0", 12-len(code)) + code
	}
	key := strings.TrimSpace(u.key())
	endpoint := u.base
	if endpoint == "" {
		endpoint = upcTrialURL
		if key != "" {
			endpoint = upcPaidURL
		}
	}
	ctx, cancel := context.WithTimeout(ctx, offTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"?upc="+url.QueryEscape(code), nil)
	if err != nil {
		return Product{}, false, fmt.Errorf("%w: %v", ErrOFF, err) //nolint:errorlint // flatten: one sentinel to branch on
	}
	req.Header.Set("Accept", "application/json")
	if key != "" {
		req.Header.Set("user_key", key)
		req.Header.Set("key_type", "3scale")
	}
	resp, err := u.client.Do(req)
	if err != nil {
		return Product{}, false, fmt.Errorf("%w: %v", ErrOFF, err) //nolint:errorlint // flatten: one sentinel to branch on
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, offMaxBody))
	if err != nil {
		return Product{}, false, fmt.Errorf("%w: %v", ErrOFF, err) //nolint:errorlint // flatten: one sentinel to branch on
	}
	var a upcAnswer
	_ = json.Unmarshal(body, &a) // error answers carry a code too; a bad body fails below
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		u.bucket.pause(upcPause(resp.Header, time.Now()))
		return Product{}, false, ErrRateLimited
	case resp.StatusCode == http.StatusNotFound,
		resp.StatusCode == http.StatusBadRequest && a.Code == "INVALID_UPC":
		return Product{}, false, nil
	case resp.StatusCode/100 != 2:
		return Product{}, false, fmt.Errorf("%w: upcitemdb HTTP %d %s", ErrOFF, resp.StatusCode, a.Code)
	case a.Code != "OK":
		return Product{}, false, fmt.Errorf("%w: upcitemdb answered %q", ErrOFF, a.Code)
	}
	if len(a.Items) == 0 || strings.TrimSpace(a.Items[0].Title) == "" {
		return Product{}, false, nil
	}
	it := a.Items[0]
	payload, _ := json.Marshal(it)
	return Product{
		Name:         cleanTitle(it.Title),
		Brand:        strings.TrimSpace(it.Brand),
		QuantityText: strings.TrimSpace(it.Size),
		Categories:   upcCategories(it.Category),
		Payload:      payload,
		Provider:     ProviderUPCItemDB,
		// No image: they come from any shop's server, and images are only
		// fetched from the Open Facts hosts.
	}, true, nil
}

// upcPause reads how long to stop asking after a 429: Retry-After, else the
// daily window's reset time, else a minute.
func upcPause(h http.Header, now time.Time) time.Duration {
	if h.Get("Retry-After") != "" {
		return retryAfter(h.Get("Retry-After"))
	}
	if n, err := strconv.ParseInt(strings.TrimSpace(h.Get("X-RateLimit-Reset")), 10, 64); err == nil && n > 0 {
		if d := time.Unix(n, 0).Sub(now); d > 0 {
			return min(d, upcMaxPause)
		}
	}
	return time.Minute
}

var spaces = regexp.MustCompile(`\s+`)

// cleanTitle trims a shop title: collapsed spaces, at most 120 characters.
func cleanTitle(title string) string {
	t := spaces.ReplaceAllString(strings.TrimSpace(title), " ")
	if r := []rune(t); len(r) > 120 {
		t = strings.TrimSpace(string(r[:120]))
	}
	return t
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

// upcCategories turns "Home & Garden > Household Supplies > Laundry
// Detergent" into Open Facts style tags, most general first, so the same
// resolver fallback reads them ("en:laundry-detergent").
func upcCategories(c string) []string {
	out := []string{}
	for part := range strings.SplitSeq(c, ">") {
		if s := strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(part), "-"), "-"); s != "" {
			out = append(out, "en:"+s)
		}
	}
	return out
}
