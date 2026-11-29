package barcode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// offFields are the only product fields asked for (smaller, faster answers).
const offFields = "code,product_name,product_name_en,product_name_fr,brands,quantity,product_quantity,product_quantity_unit,categories_tags,image_front_small_url"

// OFF client limits (architecture-m3 §5).
const (
	offTimeout = 5 * time.Second
	// offPerMinute stays well under OFF's 100 product reads/min per client.
	offPerMinute = 30
	offMaxBody   = 1 << 20
)

// Errors from the OFF client.
var (
	// ErrRateLimited: the local token bucket is empty or OFF asked us to
	// slow down. Not cached; the next scan may try again.
	ErrRateLimited = errors.New("open food facts rate limit")
	// ErrOFF is any other failure (network, 5xx, bad JSON).
	ErrOFF = errors.New("open food facts unavailable")
)

// Product is what Stockpot keeps of an OFF product.
type Product struct {
	Name         string
	Brand        string
	QuantityText string
	Categories   []string // OFF tags, most general first ("en:dairies")
	ImageURL     string
	Payload      json.RawMessage // the product object as received
}

// OFF reads products from Open Food Facts.
type OFF struct {
	client    *http.Client
	base      func() string
	userAgent string
	bucket    *bucket
}

// NewOFF returns a client. base gives the API origin (a live setting);
// userAgent identifies the app ("Stockpot/r30 (+https://…)"), no personal data.
func NewOFF(client *http.Client, base func() string, userAgent string) *OFF {
	if client == nil {
		client = &http.Client{}
	}
	return &OFF{client: client, base: base, userAgent: userAgent, bucket: newBucket(offPerMinute, time.Minute, time.Now)}
}

// offProduct is the API v2 answer.
type offAnswer struct {
	Status  int             `json:"status"`
	Product json.RawMessage `json:"product"`
}

type offProduct struct {
	Name     string          `json:"product_name"`
	NameEN   string          `json:"product_name_en"`
	NameFR   string          `json:"product_name_fr"`
	Brands   string          `json:"brands"`
	Quantity string          `json:"quantity"`
	Tags     []string        `json:"categories_tags"`
	Image    string          `json:"image_front_small_url"`
	PQty     json.RawMessage `json:"product_quantity"`
	PUnit    string          `json:"product_quantity_unit"`
}

// Get looks up a GTIN-14. found is false for a code OFF doesn't know.
func (o *OFF) Get(ctx context.Context, gtin string) (Product, bool, error) {
	if !o.bucket.take() {
		return Product{}, false, ErrRateLimited
	}
	// OFF keys products by the shortest form (EAN-13 or UPC-A + leading 0).
	code := strings.TrimLeft(gtin, "0")
	if len(code) < 13 {
		code = strings.Repeat("0", 13-len(code)) + code
	}
	base := strings.TrimRight(o.base(), "/")
	u := fmt.Sprintf("%s/api/v2/product/%s.json?fields=%s", base, url.PathEscape(code), offFields)
	ctx, cancel := context.WithTimeout(ctx, offTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return Product{}, false, fmt.Errorf("%w: %v", ErrOFF, err) //nolint:errorlint // flatten: one sentinel to branch on
	}
	req.Header.Set("User-Agent", o.userAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := o.client.Do(req)
	if err != nil {
		return Product{}, false, fmt.Errorf("%w: %v", ErrOFF, err) //nolint:errorlint // flatten: one sentinel to branch on
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, offMaxBody))
	if err != nil {
		return Product{}, false, fmt.Errorf("%w: %v", ErrOFF, err) //nolint:errorlint // flatten: one sentinel to branch on
	}
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		o.bucket.pause(retryAfter(resp.Header.Get("Retry-After")))
		return Product{}, false, ErrRateLimited
	case resp.StatusCode == http.StatusNotFound:
		return Product{}, false, nil
	case resp.StatusCode/100 != 2:
		return Product{}, false, fmt.Errorf("%w: HTTP %d", ErrOFF, resp.StatusCode)
	}
	var a offAnswer
	if err := json.Unmarshal(body, &a); err != nil {
		return Product{}, false, fmt.Errorf("%w: %v", ErrOFF, err) //nolint:errorlint // flatten: one sentinel to branch on
	}
	if a.Status != 1 || len(a.Product) == 0 {
		return Product{}, false, nil
	}
	var p offProduct
	if err := json.Unmarshal(a.Product, &p); err != nil {
		return Product{}, false, fmt.Errorf("%w: %v", ErrOFF, err) //nolint:errorlint // flatten: one sentinel to branch on
	}
	out := Product{
		Name:         firstNonEmpty(p.NameEN, p.Name, p.NameFR),
		Brand:        strings.TrimSpace(strings.Split(p.Brands, ",")[0]),
		QuantityText: strings.TrimSpace(p.Quantity),
		Categories:   p.Tags,
		ImageURL:     p.Image,
		Payload:      a.Product,
	}
	if out.QuantityText == "" && len(p.PQty) > 0 && p.PUnit != "" {
		out.QuantityText = strings.Trim(string(p.PQty), `"`) + " " + p.PUnit
	}
	if out.Name == "" {
		return Product{}, false, nil // a barcode-only stub is no help
	}
	return out, true, nil
}

func firstNonEmpty(ss ...string) string {
	for _, s := range ss {
		if s = strings.TrimSpace(s); s != "" {
			return s
		}
	}
	return ""
}

// retryAfter reads a Retry-After header in seconds (default one minute,
// at most an hour).
func retryAfter(h string) time.Duration {
	n, err := strconv.Atoi(strings.TrimSpace(h))
	if err != nil || n <= 0 {
		return time.Minute
	}
	return min(time.Duration(n)*time.Second, time.Hour)
}

// bucket is a token bucket: capacity n, refilled evenly over per.
type bucket struct {
	mu    sync.Mutex
	n     float64
	cap   float64
	rate  float64 // tokens per second
	last  time.Time
	until time.Time // paused (OFF said 429) until then
	now   func() time.Time
}

func newBucket(n int, per time.Duration, now func() time.Time) *bucket {
	return &bucket{n: float64(n), cap: float64(n), rate: float64(n) / per.Seconds(), last: now(), now: now}
}

func (b *bucket) take() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	t := b.now()
	if t.Before(b.until) {
		return false
	}
	b.n = min(b.cap, b.n+t.Sub(b.last).Seconds()*b.rate)
	b.last = t
	if b.n < 1 {
		return false
	}
	b.n--
	return true
}

func (b *bucket) pause(d time.Duration) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.until = b.now().Add(d)
}
