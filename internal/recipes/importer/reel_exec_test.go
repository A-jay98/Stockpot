package importer

import (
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
for a in "$@"; do
  if [ "$a" = "--dump-single-json" ]; then
    echo '{"_type":"playlist","description":"Kashk 😎","title":"Post","thumbnail":"https://cdn.example/t.jpg","entries":[{"description":""},{"description":""}]}'
    exit 0
  fi
done
out=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
d=$(dirname "$out")
for i in 1 2; do
  ffmpeg -nostdin -loglevel error -f lavfi -i testsrc=size=320x240:rate=10 -f lavfi -i sine=frequency=440 -t 4 -shortest -c:v libx264 -pix_fmt yuv420p -c:a aac "$d/item-$i.mp4" || exit 1
done
`
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil { //nolint:gosec // test script
		t.Fatal(err)
	}
	y := &YtDLP{Bin: script, TempDir: dir}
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
