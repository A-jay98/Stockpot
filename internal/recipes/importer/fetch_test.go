package importer

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

// loopbackOK lets tests reach httptest servers (127.0.0.1) while every other
// rule of PublicOnly still applies.
func loopbackOK(a netip.Addr) error {
	if a.Unmap() == netip.MustParseAddr("127.0.0.1") {
		return nil
	}
	return PublicOnly(nil)(a)
}

// testFetcher reaches httptest servers, which listen on random ports.
func testFetcher(policy AddrPolicy) *Fetcher {
	f := NewFetcher(policy)
	f.anyPort = true
	return f
}

type ownSet []netip.Addr

func (o ownSet) Has(a netip.Addr) bool {
	for _, x := range o {
		if x == a.Unmap() {
			return true
		}
	}
	return false
}

func TestPublicOnly(t *testing.T) {
	own := netip.MustParseAddr("203.0.114.7")
	p := PublicOnly(ownSet{own})
	for _, s := range []string{
		"127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.100.1.1",
		"0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2001:0:4136:e378::1", "224.0.0.1", "203.0.114.7",
	} {
		if err := p(netip.MustParseAddr(s)); !errors.Is(err, ErrBlockedAddress) {
			t.Errorf("%s allowed", s)
		}
	}
	for _, s := range []string{"8.8.8.8", "151.101.1.1", "2606:4700::1111"} {
		if err := p(netip.MustParseAddr(s)); err != nil {
			t.Errorf("%s refused: %v", s, err)
		}
	}
}

func page(body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(body))
	}
}

func TestFetchPage(t *testing.T) {
	srv := httptest.NewServer(page("<html>hi</html>"))
	defer srv.Close()
	p, lg, err := testFetcher(loopbackOK).FetchPage(t.Context(), srv.URL+"/r#frag")
	if err != nil {
		t.Fatal(err)
	}
	if string(p.Body) != "<html>hi</html>" || lg.Status != 200 || lg.Bytes != 15 || lg.Purpose != "page" {
		t.Fatalf("page %q, log %+v", p.Body, lg)
	}
}

func TestFetchRefusesLoopbackByDefault(t *testing.T) {
	srv := httptest.NewServer(page("secret"))
	defer srv.Close()
	_, _, err := testFetcher(PublicOnly(nil)).FetchPage(t.Context(), srv.URL)
	if !errors.Is(err, ErrBlockedAddress) || Retryable(err) {
		t.Fatalf("err = %v", err)
	}
	// A hostname that resolves to loopback is refused the same way: the check
	// runs on the resolved address at connect time.
	_, _, err = testFetcher(PublicOnly(nil)).FetchPage(t.Context(), strings.Replace(srv.URL, "127.0.0.1", "localhost", 1))
	if !errors.Is(err, ErrBlockedAddress) {
		t.Fatalf("localhost: %v", err)
	}
}

func TestFetchRefusesRedirectToPrivateAddress(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/meta":
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		case "/lan":
			http.Redirect(w, r, "http://10.0.0.1:8080/admin", http.StatusMovedPermanently)
		case "/file":
			http.Redirect(w, r, "file:///etc/passwd", http.StatusFound)
		}
	}))
	defer srv.Close()
	f := testFetcher(loopbackOK)
	for _, path := range []string{"/meta", "/lan"} {
		_, lg, err := f.FetchPage(t.Context(), srv.URL+path)
		if !errors.Is(err, ErrBlockedAddress) {
			t.Errorf("%s: err = %v", path, err)
		}
		if lg.Err == nil {
			t.Errorf("%s: log has no error", path)
		}
	}
	if _, _, err := f.FetchPage(t.Context(), srv.URL+"/file"); !errors.Is(err, ErrBadURL) {
		t.Errorf("file redirect: %v", err)
	}
}

func TestFetchLimits(t *testing.T) {
	var hops int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/loop":
			hops++
			http.Redirect(w, r, "/loop", http.StatusFound)
		case "/big":
			w.Header().Set("Content-Type", "text/html")
			chunk := make([]byte, 1<<20)
			for range 6 {
				_, _ = w.Write(chunk)
			}
		case "/pdf":
			w.Header().Set("Content-Type", "application/pdf")
		case "/gone":
			w.WriteHeader(http.StatusNotFound)
		case "/busy":
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/img":
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = w.Write([]byte{0xff, 0xd8, 0xff})
		}
	}))
	defer srv.Close()
	f := testFetcher(loopbackOK)
	if _, _, err := f.FetchPage(t.Context(), srv.URL+"/loop"); !errors.Is(err, ErrTooManyHops) || hops != maxRedirects+1 {
		t.Errorf("loop: %v after %d hops", err, hops)
	}
	if _, _, err := f.FetchPage(t.Context(), srv.URL+"/big"); !errors.Is(err, ErrTooLarge) {
		t.Errorf("big: %v", err)
	}
	if _, _, err := f.FetchPage(t.Context(), srv.URL+"/pdf"); !errors.Is(err, ErrNotHTML) {
		t.Errorf("pdf: %v", err)
	}
	if _, _, err := f.FetchPage(t.Context(), srv.URL+"/gone"); Retryable(err) {
		t.Errorf("404 retryable: %v", err)
	}
	if _, _, err := f.FetchPage(t.Context(), srv.URL+"/busy"); !Retryable(err) {
		t.Errorf("503 not retryable: %v", err)
	}
	if _, _, err := f.FetchImage(t.Context(), srv.URL+"/pdf"); !errors.Is(err, ErrNotImage) {
		t.Errorf("image pdf: %v", err)
	}
	if p, _, err := f.FetchImage(t.Context(), srv.URL+"/img"); err != nil || len(p.Body) != 3 {
		t.Errorf("image: %v", err)
	}
	for _, bad := range []string{"ftp://x.test/", "javascript:alert(1)", "http://user:pw@x.test/", "/relative"} {
		if _, _, err := f.FetchPage(t.Context(), bad); !errors.Is(err, ErrBadURL) {
			t.Errorf("%s: %v", bad, err)
		}
	}
}

func TestFetchOnlyWebPorts(t *testing.T) {
	srv := httptest.NewServer(page("<html>hi</html>"))
	defer srv.Close()
	_, _, err := NewFetcher(loopbackOK).FetchPage(t.Context(), srv.URL)
	if !errors.Is(err, ErrBlockedAddress) || !strings.Contains(err.Error(), "port") {
		t.Fatalf("err = %v", err)
	}
}

func TestOwnAddrsEgressAndSetting(t *testing.T) {
	wan := netip.MustParseAddr("198.51.99.20")
	answer := []netip.Addr{wan}
	var fail error
	extra, _ := ParseAddrList("203.0.200.0/24, 198.51.98.7")
	o := NewOwnAddrs(func(context.Context) ([]netip.Addr, error) { return answer, fail }, func() []netip.Prefix { return extra })
	o.Refresh(t.Context())
	p := PublicOnly(o)
	for _, s := range []string{"198.51.99.20", "::ffff:198.51.99.20", "203.0.200.9", "198.51.98.7"} {
		if err := p(netip.MustParseAddr(s)); !errors.Is(err, ErrBlockedAddress) {
			t.Errorf("%s allowed", s)
		}
	}
	// A CDN address in front of the app is someone else's too: not blocked.
	if err := p(netip.MustParseAddr("104.21.70.124")); err != nil {
		t.Errorf("CDN address refused: %v", err)
	}
	// The home IP changes: the new one is blocked, the old one released.
	answer = []netip.Addr{netip.MustParseAddr("198.51.99.21")}
	o.Refresh(t.Context())
	if p(netip.MustParseAddr("198.51.99.21")) == nil || p(wan) != nil {
		t.Fatal("refresh not applied")
	}
	// A failed lookup keeps the last answer.
	answer, fail = nil, errors.New("offline")
	o.Refresh(t.Context())
	if p(netip.MustParseAddr("198.51.99.21")) == nil {
		t.Fatal("lookup failure forgot the WAN IP")
	}
	// Dual stack: only the v6 lookup answers this round; the v4 one stays.
	answer, fail = []netip.Addr{netip.MustParseAddr("2001:db8:1::5")}, nil
	o.Refresh(t.Context())
	if p(netip.MustParseAddr("198.51.99.21")) == nil || p(netip.MustParseAddr("2001:db8:1::5")) == nil {
		t.Fatal("one family's failure dropped the other's answer")
	}
	// And a fresh v4 answer replaces the old v4 while keeping the v6.
	answer = []netip.Addr{netip.MustParseAddr("198.51.99.22")}
	o.Refresh(t.Context())
	if p(netip.MustParseAddr("198.51.99.21")) != nil || p(netip.MustParseAddr("198.51.99.22")) == nil || p(netip.MustParseAddr("2001:db8:1::5")) == nil {
		t.Fatal("per-family update wrong")
	}
}

func TestEgressIP(t *testing.T) {
	trace := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("fl=1\nh=1.1.1.1\nip=198.51.99.20\nts=1\n"))
	}))
	defer trace.Close()
	bare := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("2001:db8::7\n"))
	}))
	defer bare.Close()
	got, err := EgressIP(http.DefaultClient, trace.URL, bare.URL, "http://127.0.0.1:1/")(t.Context())
	if err != nil || len(got) != 2 || got[0] != netip.MustParseAddr("198.51.99.20") || got[1] != netip.MustParseAddr("2001:db8::7") {
		t.Fatalf("got %v, %v", got, err)
	}
	if _, err := EgressIP(http.DefaultClient, "http://127.0.0.1:1/")(t.Context()); err == nil {
		t.Fatal("no error when every lookup fails")
	}
}

func TestParseAddrList(t *testing.T) {
	if ps, err := ParseAddrList(""); err != nil || len(ps) != 0 {
		t.Fatalf("empty: %v %v", ps, err)
	}
	if _, err := ParseAddrList("1.2.3.4, example.com"); err == nil {
		t.Fatal("hostname accepted")
	}
}

func TestFetchRestrictedHosts(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/away" {
			http.Redirect(w, r, strings.Replace("http://"+r.Host+"/ok", "127.0.0.1", "localhost", 1), http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("ok"))
	}))
	defer srv.Close()
	f := testFetcher(loopbackOK).Restrict("127.0.0.1")
	if _, _, err := f.FetchPage(t.Context(), srv.URL+"/ok"); err != nil {
		t.Fatalf("allowed host: %v", err)
	}
	if _, _, err := f.FetchPage(t.Context(), strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)); !errors.Is(err, ErrHostNotAllowed) {
		t.Fatalf("other host: %v", err)
	}
	if _, _, err := f.FetchPage(t.Context(), srv.URL+"/away"); !errors.Is(err, ErrHostNotAllowed) {
		t.Fatalf("redirect to other host: %v", err)
	}
}
