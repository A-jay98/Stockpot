package importer

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A timeout kills the tool's children too (yt-dlp's ffmpeg), not only the tool.
func TestRunKillsProcessGroupOnTimeout(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "child.pid")
	script := filepath.Join(dir, "fake-yt-dlp")
	body := "#!/bin/sh\nsleep 30 &\necho $! > " + pidFile + "\nwait\n"
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil { //nolint:gosec // test script
		t.Fatal(err)
	}
	_, err := (&YtDLP{}).run(t.Context(), 300*time.Millisecond, script)
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("err = %v", err)
	}
	raw, err := os.ReadFile(pidFile) //nolint:gosec // test temp file
	if err != nil {
		t.Fatal(err)
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
	deadline := time.Now().Add(5 * time.Second) // a killed child may stay a zombie until init reaps it
	for syscall.Kill(pid, 0) == nil {
		if time.Now().After(deadline) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
			t.Fatalf("child %d still running", pid)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestRunCapsOutput(t *testing.T) {
	_, err := (&YtDLP{}).run(t.Context(), 5*time.Second, "/bin/sh", "-c", "head -c 5000000 /dev/zero")
	if err == nil || !strings.Contains(err.Error(), "output over") {
		t.Fatalf("err = %v", err)
	}
}

// Read with a fake yt-dlp and the real ffmpeg: a two-video carousel whose
// metadata has no durations (as Instagram gives without a login) still
// yields each video's audio and frames.
func TestReadCarouselWithFFmpeg(t *testing.T) {
	for _, tool := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool + " not installed")
		}
	}
	dir := t.TempDir()
	script := filepath.Join(dir, "fake-yt-dlp")
	body := `#!/bin/sh
out=""; prev=""; dl=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  if [ "$a" = "--no-simulate" ]; then dl=1; fi
  prev="$a"
done
if [ -n "$dl" ]; then
  d=$(dirname "$out")
  for i in 1 2; do
    ffmpeg -nostdin -loglevel error -f lavfi -i testsrc=size=320x240:rate=10 -f lavfi -i sine=frequency=440 -t 4 -shortest -c:v libx264 -pix_fmt yuv420p -c:a aac "$d/item-$i.mp4" || exit 1
  done
  echo "[download] done"
fi
echo '{"_type":"playlist","description":"Kashk 😎","title":"Post","thumbnail":"https://cdn.example/t.jpg","entries":[{"description":""},{"description":""}]}'
`
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil { //nolint:gosec // test script
		t.Fatal(err)
	}
	y := &YtDLP{Bin: script, TempDir: dir, Gap: -1}
	r, err := y.Read(t.Context(), "https://www.instagram.com/p/C9xAbc123/", ReadOptions{Audio: true, Frames: true})
	if err != nil {
		t.Fatal(err)
	}
	if r.Caption != "Kashk 😎" || r.Thumbnail != "https://cdn.example/t.jpg" || len(r.Items) != 2 {
		t.Fatalf("reel %+v", r)
	}
	for _, it := range r.Items {
		if it.Seconds < 3 || len(it.Audio) == 0 || len(it.Frames) < 2 || !strings.HasPrefix(string(it.Frames[0]), "\xff\xd8") {
			t.Fatalf("item %d: %.1f s, audio %d B, %d frames; notes %v", it.Index, it.Seconds, len(it.Audio), len(it.Frames), r.Notes)
		}
	}
	// Caption only: nothing downloaded.
	r, err = y.Read(t.Context(), "https://www.instagram.com/reel/C9xAbc123/", ReadOptions{})
	if err != nil || len(r.Items) != 0 || r.Caption == "" {
		t.Fatalf("caption only: %+v %v", r, err)
	}
}

func TestRateLimitIsNotBlocked(t *testing.T) {
	err := classifyYtDLP(&runError{err: errors.New("exit status 1"), stderr: "ERROR: [Instagram] X: Unable to download webpage: HTTP Error 429: Too Many Requests"})
	if !errors.Is(err, ErrReelRateLimited) || errors.Is(err, ErrReelBlocked) {
		t.Fatalf("429: %v", err)
	}
	err = classifyYtDLP(&runError{err: errors.New("exit status 1"), stderr: "ERROR: [Instagram] X: login required"})
	if !errors.Is(err, ErrReelBlocked) {
		t.Fatalf("login: %v", err)
	}
}

// With cookies set, yt-dlp gets a cookies file instead of --no-cookies.
func TestReadPassesCookies(t *testing.T) {
	dir := t.TempDir()
	seen := filepath.Join(dir, "seen")
	script := filepath.Join(dir, "fake-yt-dlp")
	body := `#!/bin/sh
prev=""; for a in "$@"; do
  if [ "$prev" = "--cookies" ]; then cat "$a" > ` + seen + `; fi
  if [ "$a" = "--no-cookies" ]; then echo none > ` + seen + `; fi
  prev="$a"
done
echo '{"description":"cap"}'
`
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil { //nolint:gosec // test script
		t.Fatal(err)
	}
	cookies := "# Netscape HTTP Cookie File\n.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\tabc"
	y := &YtDLP{Bin: script, TempDir: dir, Gap: -1, Cookies: func() string { return cookies }}
	if _, err := y.Read(t.Context(), "https://www.instagram.com/reel/C9xAbc123/", ReadOptions{}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(seen); !strings.Contains(string(b), "sessionid\tabc") { //nolint:gosec // test temp file
		t.Fatalf("cookies seen %q", b)
	}
	y.Cookies = func() string { return "" }
	if _, err := y.Read(t.Context(), "https://www.instagram.com/reel/C9xAbc123/", ReadOptions{}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(seen); strings.TrimSpace(string(b)) != "none" { //nolint:gosec // test temp file
		t.Fatalf("without cookies: %q", b)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "stockpot-reel-*")); len(left) != 0 {
		t.Fatalf("temp dirs left: %v", left)
	}
}
