package importer

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// testVideo makes a short MP4 with sound, or skips without ffmpeg.
func testVideo(t *testing.T) []byte {
	t.Helper()
	for _, tool := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " not installed")
		}
	}
	path := filepath.Join(t.TempDir(), "v.mp4")
	cmd := exec.CommandContext(t.Context(), "ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10",
		"-f", "lavfi", "-i", "sine=frequency=440", "-t", "3", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
	b, err := os.ReadFile(path) //nolint:gosec // test temp file
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// failingYtDLP is a yt-dlp that Instagram rate-limits, counting its calls.
func failingYtDLP(t *testing.T) (bin, calls string) {
	t.Helper()
	dir := t.TempDir()
	calls = filepath.Join(dir, "calls")
	bin = filepath.Join(dir, "yt-dlp")
	body := "#!/bin/sh\necho x >> " + calls + "\necho 'ERROR: [Instagram] X: Unable to download webpage: HTTP Error 429: Too Many Requests' >&2\nexit 1\n"
	if err := os.WriteFile(bin, []byte(body), 0o700); err != nil { //nolint:gosec // test script
		t.Fatal(err)
	}
	return bin, calls
}

func countCalls(path string) int {
	b, _ := os.ReadFile(path) //nolint:gosec // test temp file
	return strings.Count(string(b), "x")
}

// cobalt gives the videos; with the caption already known Instagram isn't asked.
func TestCobaltSuppliesVideosWithoutInstagram(t *testing.T) {
	video := testVideo(t)
	e := newEnv(t)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			var in map[string]string
			_ = json.NewDecoder(r.Body).Decode(&in)
			if in["url"] != "https://www.instagram.com/p/C9xAbc123/" || r.Header.Get("Authorization") != "Api-Key k1" {
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "picker", "picker": []map[string]string{
				{"type": "video", "url": srv.URL + "/tunnel/1"}, {"type": "photo", "url": srv.URL + "/p.jpg"}, {"type": "video", "url": srv.URL + "/tunnel/2"},
			}})
		default:
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(video)
		}
	}))
	t.Cleanup(srv.Close)
	for k, v := range map[string]string{SettingCobaltURL.Key(): srv.URL + "/", SettingCobaltKey.Key(): "k1"} {
		raw, _ := json.Marshal(v)
		if err := e.store.Set(t.Context(), k, raw, nil); err != nil {
			t.Fatal(err)
		}
	}
	bin, calls := failingYtDLP(t)
	y := &YtDLP{Bin: bin, TempDir: t.TempDir(), Gap: -1, Pre: []ReelSource{&Cobalt{Settings: e.store}}}
	r, err := y.Read(t.Context(), "https://www.instagram.com/p/C9xAbc123/", ReadOptions{Audio: true, HaveCaption: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Items) != 2 || len(r.Items[0].Audio) == 0 || countCalls(calls) != 0 {
		t.Fatalf("items %d, instagram calls %d, notes %v", len(r.Items), countCalls(calls), r.Notes)
	}
	// Without the caption, Instagram is still asked (only for it); its 429
	// doesn't lose the videos.
	r, err = y.Read(t.Context(), "https://www.instagram.com/p/C9xAbc123/", ReadOptions{Audio: true})
	if err != nil || len(r.Items) != 2 || countCalls(calls) != 1 || !strings.Contains(strings.Join(r.Notes, "\n"), "429") {
		t.Fatalf("err %v, items %d, calls %d, notes %v", err, len(r.Items), countCalls(calls), r.Notes)
	}
}

// Apify gives the caption and videos when Instagram rate-limits the server.
func TestApifyIsTheFallback(t *testing.T) {
	video := testVideo(t)
	e := newEnv(t)
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/v2/acts/apify~instagram-scraper/run-sync-get-dataset-items"):
			if r.Header.Get("Authorization") != "Bearer tok" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]any{{
				"type": "Sidecar", "caption": "Kashk bademjan 😎", "ownerUsername": "chef", "displayUrl": "https://cdn.example/t.jpg",
				"childPosts": []map[string]string{{"type": "Video", "videoUrl": srv.URL + "/v1.mp4"}, {"type": "Image"}},
			}})
		default:
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(video)
		}
	}))
	t.Cleanup(srv.Close)
	old := apifyBase
	apifyBase = srv.URL
	t.Cleanup(func() { apifyBase = old })
	raw, _ := json.Marshal("tok")
	if err := e.store.Set(t.Context(), SettingApifyToken.Key(), raw, nil); err != nil {
		t.Fatal(err)
	}
	bin, calls := failingYtDLP(t)
	y := &YtDLP{Bin: bin, TempDir: t.TempDir(), Gap: -1, Post: []ReelSource{&Apify{Settings: e.store, Fetcher: testFetcher(loopbackOK)}}}
	r, err := y.Read(t.Context(), "https://www.instagram.com/reel/C9xAbc123/", ReadOptions{Audio: true, Frames: true})
	if err != nil {
		t.Fatal(err)
	}
	if r.Caption != "Kashk bademjan 😎" || r.Uploader != "chef" || len(r.Items) != 1 || len(r.Items[0].Frames) == 0 || countCalls(calls) != 1 {
		t.Fatalf("reel %q items %d calls %d notes %v", r.Caption, len(r.Items), countCalls(calls), r.Notes)
	}
	// With no source configured, the 429 reaches the job (which backs off).
	y.Post = nil
	if _, err := y.Read(t.Context(), "https://www.instagram.com/reel/C9xAbc123/", ReadOptions{}); !errors.Is(err, ErrReelRateLimited) {
		t.Fatalf("err = %v", err)
	}
}

// Instagram calls are serialized and spaced.
func TestInstagramCallsAreSpaced(t *testing.T) {
	y := &YtDLP{Gap: 150 * time.Millisecond}
	start := time.Now()
	for range 3 {
		if err := y.waitTurn(t.Context()); err != nil {
			t.Fatal(err)
		}
		y.doneTurn()
	}
	if d := time.Since(start); d < 300*time.Millisecond {
		t.Fatalf("3 calls took %s", d)
	}
}
