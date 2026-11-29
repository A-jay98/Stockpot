package importer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Reel limits.
const (
	maxReelSeconds  = 10 * 60 // all videos of a post together
	maxReelItems    = 10      // videos read from one post
	maxFrames       = 16      // frames sent to the vision model per post
	maxItemFrames   = 12
	infoTimeout     = 45 * time.Second
	mediaTimeout    = 5 * time.Minute
	toolTimeout     = 10 * time.Second
	ffmpegTimeout   = time.Minute
	maxCaptionRunes = 6000
	maxVideoBytes   = 100 << 20
)

// ErrReelBlocked means yt-dlp could not read the post without a login (or
// was rate limited); the user pastes the caption instead.
var ErrReelBlocked = errors.New("instagram did not let us read this post")

// ErrReelRateLimited means Instagram answered 429 (too many requests from
// this server): the import waits and tries again later.
var ErrReelRateLimited = errors.New("instagram is rate-limiting this server")

// ErrToolMissing means yt-dlp (or ffmpeg) is not installed on the server.
var ErrToolMissing = errors.New("yt-dlp is not installed on the server")

// Reel is what a public reel or post gives without logging in.
type Reel struct {
	Caption  string
	Title    string
	Uploader string
	// Thumbnail is the post's cover image URL, if any.
	Thumbnail string
	// Seconds is the length of the videos read, together.
	Seconds float64
	// Items are the post's videos in order (a carousel has several), with
	// what was asked for: the audio track (m4a) and frames (JPEG).
	Items []ReelItem
	// Notes say what was skipped and why, for the import log.
	Notes []string
}

// ReelItem is one video of a post.
type ReelItem struct {
	Index   int // 1-based position in the post
	Seconds float64
	Audio   []byte
	Frames  [][]byte
}

// ReadOptions says what to download besides the caption.
type ReadOptions struct {
	Audio  bool // each video's audio, for transcription
	Frames bool // a few frames of each video, for the vision model
	// HaveCaption: the caption is already known, so Instagram is only asked
	// for videos no other source had.
	HaveCaption bool
	// SkipInstagram: Instagram is rate-limiting the server, so only the
	// other sources are asked.
	SkipInstagram bool
}

// Reels reads Instagram posts.
type Reels interface {
	Read(ctx context.Context, postURL string, opts ReadOptions) (Reel, error)
	Status(ctx context.Context) ToolStatus
}

// ToolStatus is what Admin → Recipes shows about the tools.
type ToolStatus struct {
	YtDLP, FFmpeg               bool
	YtDLPVersion, FFmpegVersion string
	Error                       string
}

// instagramHost matches the hosts an Instagram import may name.
var instagramHost = regexp.MustCompile(`(?i)^(?:www\.|m\.)?(?:instagram\.com|instagr\.am)$`)

// IsInstagram reports whether raw is an Instagram post or reel URL.
func IsInstagram(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	return (u.Scheme == "https" || u.Scheme == "http") && instagramHost.MatchString(u.Hostname())
}

var reelPath = regexp.MustCompile(`^/(?:[A-Za-z0-9_.]+/)?(reel|reels|p|tv)/([A-Za-z0-9_-]{5,64})/?$`)

// canonicalReel rebuilds a post URL from its shortcode, so nothing but a
// plain https Instagram URL ever reaches yt-dlp. Posts (/p/, which may be
// carousels) keep their path; reels and IGTV become /reel/.
func canonicalReel(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || !instagramHost.MatchString(u.Hostname()) {
		return "", ErrBadURL
	}
	m := reelPath.FindStringSubmatch(u.Path)
	if m == nil {
		return "", fmt.Errorf("%w: not an Instagram post or reel link", ErrBadURL)
	}
	kind := "reel"
	if m[1] == "p" {
		kind = "p"
	}
	return "https://www.instagram.com/" + kind + "/" + m[2] + "/", nil
}

// YtDLP runs yt-dlp and ffmpeg from PATH. By default no cookies or login are
// passed (AJ, 2026-11-27): private or login-walled posts go to needs_input.
// When Cookies returns a Netscape cookies.txt (recipes.instagram_cookies),
// yt-dlp reads as that account, which Instagram rate-limits far less.
type YtDLP struct {
	// Bin, FFmpeg and FFprobe default to "yt-dlp", "ffmpeg" and "ffprobe"
	// on PATH.
	Bin, FFmpeg, FFprobe string
	// TempDir defaults to os.TempDir().
	TempDir string
	// Cookies returns the cookies.txt to read with, "" for none.
	Cookies func() string
	// Proxy returns a proxy URL for yt-dlp's Instagram requests, "" for none.
	Proxy func() string
	// Pre sources are tried for the videos before Instagram; Post sources
	// when Instagram didn't give the caption or the videos (reelsrc.go).
	Pre, Post []ReelSource
	// Gap is the least time between two Instagram calls (default igGap);
	// a random part up to half of it is added.
	Gap time.Duration

	mu     sync.Mutex
	cached ToolStatus
	at     time.Time

	// ig serializes Instagram calls; lastIG is when the last one ended.
	ig     sync.Mutex
	lastIG time.Time
}

// igGap spaces Instagram calls so the server reads like one person
// browsing, not a scraper.
const igGap = 20 * time.Second

// Status reports whether the tools are installed and their versions
// (cached for a minute).
func (y *YtDLP) Status(ctx context.Context) ToolStatus {
	y.mu.Lock()
	defer y.mu.Unlock()
	if !y.at.IsZero() && time.Since(y.at) < time.Minute {
		return y.cached
	}
	var st ToolStatus
	if out, err := y.run(ctx, toolTimeout, y.bin(), "--version"); err == nil {
		st.YtDLP, st.YtDLPVersion = true, firstLine(out)
	} else {
		st.Error = err.Error()
	}
	if out, err := y.run(ctx, toolTimeout, y.ffmpeg(), "-hide_banner", "-version"); err == nil {
		st.FFmpeg = true
		st.FFmpegVersion = strings.TrimPrefix(strings.Fields(firstLine(out) + " x x")[2], "n")
	}
	y.cached, y.at = st, time.Now()
	return st
}

func (y *YtDLP) bin() string {
	if y.Bin != "" {
		return y.Bin
	}
	return "yt-dlp"
}

func (y *YtDLP) ffmpeg() string {
	if y.FFmpeg != "" {
		return y.FFmpeg
	}
	return "ffmpeg"
}

func (y *YtDLP) ffprobe() string {
	if y.FFprobe != "" {
		return y.FFprobe
	}
	return "ffprobe"
}

func firstLine(b []byte) string {
	s, _, _ := strings.Cut(strings.TrimSpace(string(b)), "\n")
	return strings.TrimSpace(s)
}

// common are flags for every yt-dlp call: no config files, no cache, no
// browser cookies, quiet, bounded network. cookieArgs adds the cookie file
// or --no-cookies.
var common = []string{
	"--ignore-config", "--no-cache-dir", "--no-cookies-from-browser", "--no-warnings",
	"--socket-timeout", "15", "--retries", "2", "--no-progress", "--sleep-requests", "1",
}

// ytInfo is the part of yt-dlp's --dump-single-json we read. A carousel is
// a playlist whose entries are its videos.
type ytInfo struct {
	Description string   `json:"description"`
	Title       string   `json:"title"`
	Uploader    string   `json:"uploader"`
	Duration    float64  `json:"duration"`
	Thumbnail   string   `json:"thumbnail"`
	Entries     []ytInfo `json:"entries"`
}

// Read gets the caption and, as asked, each video's audio and frames:
// videos from a Pre source if one has them, the caption (and the videos
// still missing) from Instagram through yt-dlp in one call, then Post
// sources for whatever Instagram didn't give. Instagram gives no video
// length without a login, so lengths come from the files (ffprobe).
func (y *YtDLP) Read(ctx context.Context, postURL string, opts ReadOptions) (Reel, error) {
	link, err := canonicalReel(postURL)
	if err != nil {
		return Reel{}, err
	}
	dir, err := os.MkdirTemp(y.TempDir, "stockpot-reel-*")
	if err != nil {
		return Reel{}, err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	media := opts.Audio || opts.Frames
	if media {
		if _, err := exec.LookPath(y.ffmpeg()); err != nil {
			media = false
		}
	}
	var r Reel
	note := func(format string, a ...any) { r.Notes = append(r.Notes, fmt.Sprintf(format, a...)) }
	if (opts.Audio || opts.Frames) && !media {
		note("ffmpeg is not installed: no audio or frames")
	}

	// 1. Videos from a source that isn't Instagram.
	for _, src := range y.Pre {
		if !media || hasVideos(dir) {
			break
		}
		if !src.Ready() {
			continue
		}
		if _, err := src.Fetch(ctx, link, dir, true); err != nil {
			note("%s: %s", src.Name(), truncate(err.Error(), 300))
			clearVideos(dir)
		} else if hasVideos(dir) {
			note("%s: videos downloaded", src.Name())
		}
	}

	// 2. Instagram, through yt-dlp: the caption, and the videos if still missing.
	gotMeta := opts.HaveCaption
	var igErr error
	switch {
	case gotMeta && (!media || hasVideos(dir)): // nothing left to ask Instagram for
	case opts.SkipInstagram:
		igErr = fmt.Errorf("%w: paused after a 429, not asked", ErrReelRateLimited)
	default:
		igErr = y.readInstagram(ctx, link, dir, media && !hasVideos(dir), opts, &r)
	}
	switch {
	case igErr == nil:
		gotMeta = true
	case errors.Is(igErr, ErrBadURL), ctx.Err() != nil:
		return Reel{}, igErr
	default:
		note("instagram: %s", truncate(igErr.Error(), 300))
	}

	// 3. Fallbacks for what Instagram didn't give.
	for _, src := range y.Post {
		needMedia := media && !hasVideos(dir)
		if gotMeta && !needMedia {
			break
		}
		if !src.Ready() {
			continue
		}
		meta, err := src.Fetch(ctx, link, dir, needMedia)
		if meta != nil && !gotMeta {
			gotMeta = true
			r.Caption, r.Title, r.Uploader, r.Thumbnail = meta.Caption, meta.Title, meta.Uploader, meta.Thumbnail
			note("%s: caption read", src.Name())
		}
		if err != nil {
			note("%s: %s", src.Name(), truncate(err.Error(), 300))
		} else if needMedia && hasVideos(dir) {
			note("%s: videos downloaded", src.Name())
		}
	}

	if !gotMeta && !hasVideos(dir) {
		return r, igErr // nothing from anyone: the job backs off or asks for the text
	}
	if media {
		y.process(ctx, dir, opts, &r)
	}
	return r, nil
}

// readInstagram runs yt-dlp once: the post's JSON, and its videos into dir
// when download is set. Calls are serialized and spaced (igGap + jitter).
func (y *YtDLP) readInstagram(ctx context.Context, link, dir string, download bool, opts ReadOptions, r *Reel) error {
	if _, err := exec.LookPath(y.bin()); err != nil {
		return ErrToolMissing
	}
	base, err := y.baseArgs(dir)
	if err != nil {
		return err
	}
	args := append(base, "--yes-playlist", "--playlist-items", fmt.Sprintf("1:%d", maxReelItems), "--dump-single-json")
	timeout := infoTimeout
	if download {
		// Small progressive MP4s when offered, else video+audio merged;
		// frames need the picture, transcripts only the sound.
		format := []string{"-f", "b[height<=720]/bv*[height<=720]+ba/b/bv*+ba", "--merge-output-format", "mp4"}
		if !opts.Frames {
			format = []string{"-f", "ba/b", "-x", "--audio-format", "m4a", "--audio-quality", "5"}
		}
		args = append(append(args, format...), "--no-simulate", "--max-filesize", strconv.Itoa(maxVideoBytes),
			"--ffmpeg-location", y.ffmpeg(), "-o", filepath.Join(dir, "item-%(playlist_index|1)s.%(ext)s"))
		timeout = mediaTimeout
	} else {
		args = append(args, "--skip-download")
	}
	args = append(args, "--", link)
	if err := y.waitTurn(ctx); err != nil {
		return err
	}
	out, err := y.run(ctx, timeout, y.bin(), args...)
	y.doneTurn()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return classifyYtDLP(err)
	}
	var info ytInfo
	if err := json.Unmarshal(lastJSON(out), &info); err != nil {
		return fmt.Errorf("yt-dlp: unreadable output: %w", err)
	}
	caption := strings.TrimSpace(info.Description)
	for _, e := range info.Entries {
		if caption != "" {
			break
		}
		caption = strings.TrimSpace(e.Description)
	}
	r.Caption, r.Title, r.Uploader = capText(caption, maxCaptionRunes), strings.TrimSpace(info.Title), info.Uploader
	if u, err := url.Parse(info.Thumbnail); err == nil && u.Scheme == "https" {
		r.Thumbnail = info.Thumbnail
	}
	if n := len(info.Entries); n > 1 {
		r.Notes = append(r.Notes, fmt.Sprintf("post has %d videos", n))
	}
	return nil
}

// lastJSON is the last line of out that holds a JSON object (yt-dlp prints
// the post's JSON last when it also downloads).
func lastJSON(out []byte) []byte {
	lines := bytes.Split(bytes.TrimSpace(out), []byte("\n"))
	for i := len(lines) - 1; i >= 0; i-- {
		if l := bytes.TrimSpace(lines[i]); len(l) > 0 && l[0] == '{' {
			return l
		}
	}
	return out
}

// waitTurn takes the Instagram slot and waits out the gap since the last
// call, with jitter.
func (y *YtDLP) waitTurn(ctx context.Context) error {
	y.ig.Lock()
	gap := y.Gap
	if gap == 0 {
		gap = igGap
	}
	if gap > 0 && !y.lastIG.IsZero() {
		wait := time.Until(y.lastIG.Add(gap + time.Duration(rand.Int64N(int64(gap/2)+1)))) //nolint:gosec // jitter
		if wait > 0 {
			t := time.NewTimer(wait)
			defer t.Stop()
			select {
			case <-ctx.Done():
				y.ig.Unlock()
				return ctx.Err()
			case <-t.C:
			}
		}
	}
	return nil
}

func (y *YtDLP) doneTurn() {
	y.lastIG = time.Now()
	y.ig.Unlock()
}

// baseArgs are the flags of every yt-dlp call, with cookies and proxy.
func (y *YtDLP) baseArgs(dir string) ([]string, error) {
	cookies, err := y.cookieArgs(dir)
	if err != nil {
		return nil, err
	}
	args := append(append([]string{}, common...), cookies...)
	if y.Proxy != nil {
		if p := strings.TrimSpace(y.Proxy()); p != "" {
			args = append(args, "--proxy", p)
		}
	}
	return args, nil
}

func clearVideos(dir string) {
	files, _ := filepath.Glob(filepath.Join(dir, "item-*"))
	for _, f := range files {
		_ = os.Remove(f)
	}
}

// process measures each downloaded video and extracts its audio and frames.
func (y *YtDLP) process(ctx context.Context, dir string, opts ReadOptions, r *Reel) {
	files, _ := filepath.Glob(filepath.Join(dir, "item-*"))
	sort.Slice(files, func(i, j int) bool { return itemIndex(files[i]) < itemIndex(files[j]) })
	if len(files) == 0 {
		r.Notes = append(r.Notes, "no video downloaded")
		return
	}
	perItem := min(maxItemFrames, max(2, maxFrames/len(files)))
	var err error
	for _, f := range files {
		if len(r.Items) >= maxReelItems {
			break
		}
		it := ReelItem{Index: itemIndex(f), Seconds: y.duration(ctx, f)}
		if r.Seconds+it.Seconds > maxReelSeconds {
			r.Notes = append(r.Notes, fmt.Sprintf("video %d skipped: over %d minutes in total", it.Index, maxReelSeconds/60))
			continue
		}
		r.Seconds += it.Seconds
		if opts.Audio {
			if it.Audio, err = y.audio(ctx, f, dir); err != nil {
				r.Notes = append(r.Notes, fmt.Sprintf("video %d: no audio (%s)", it.Index, truncate(errorTail(err), 200)))
			}
		}
		if opts.Frames {
			if it.Frames, err = y.frames(ctx, f, dir, it.Seconds, perItem, maxFrames-r.frameCount()); err != nil {
				r.Notes = append(r.Notes, fmt.Sprintf("video %d: no frames (%s)", it.Index, truncate(errorTail(err), 200)))
			}
		}
		r.Items = append(r.Items, it)
	}
}

// cookieArgs writes the cookies to dir (yt-dlp rewrites the file it reads)
// and returns the flags for them.
func (y *YtDLP) cookieArgs(dir string) ([]string, error) {
	c := ""
	if y.Cookies != nil {
		c = strings.TrimSpace(y.Cookies())
	}
	if c == "" {
		return []string{"--no-cookies"}, nil
	}
	path := filepath.Join(dir, "cookies.txt")
	if err := os.WriteFile(path, []byte(c+"\n"), 0o600); err != nil {
		return nil, err
	}
	return []string{"--cookies", path}, nil
}

func (r *Reel) frameCount() int {
	n := 0
	for _, it := range r.Items {
		n += len(it.Frames)
	}
	return n
}

var itemNumber = regexp.MustCompile(`item-(\d+)\.`)

func itemIndex(path string) int {
	m := itemNumber.FindStringSubmatch(filepath.Base(path))
	if m == nil {
		return 0
	}
	n, _ := strconv.Atoi(m[1])
	return n
}

// duration is a media file's length in seconds, 0 when unknown.
func (y *YtDLP) duration(ctx context.Context, path string) float64 {
	out, err := y.run(ctx, toolTimeout, y.ffprobe(), "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", "--", path)
	if err != nil {
		return 0
	}
	d, _ := strconv.ParseFloat(firstLine(out), 64)
	return d
}

// audio returns path's sound as small mono m4a (speech is all we need).
func (y *YtDLP) audio(ctx context.Context, path, dir string) ([]byte, error) {
	if strings.HasSuffix(path, ".m4a") {
		return readCapped(path, 25<<20)
	}
	dst := filepath.Join(dir, fmt.Sprintf("audio-%d.m4a", itemIndex(path)))
	if _, err := y.run(ctx, ffmpegTimeout, y.ffmpeg(), "-nostdin", "-hide_banner", "-loglevel", "error", "-i", path,
		"-vn", "-ac", "1", "-c:a", "aac", "-b:a", "48k", "-y", dst); err != nil {
		return nil, err
	}
	return readCapped(dst, 25<<20)
}

// frames samples up to n evenly spaced frames (at most left), 768 px wide.
func (y *YtDLP) frames(ctx context.Context, path, dir string, seconds float64, n, left int) ([][]byte, error) {
	n = min(n, left)
	if n <= 0 {
		return nil, nil
	}
	if seconds <= 0 {
		seconds = 30
	}
	every := max(seconds/float64(n), 1)
	pattern := filepath.Join(dir, fmt.Sprintf("frame-%d-%%02d.jpg", itemIndex(path)))
	if _, err := y.run(ctx, ffmpegTimeout, y.ffmpeg(), "-nostdin", "-hide_banner", "-loglevel", "error",
		"-ss", strconv.FormatFloat(every/2, 'f', 2, 64), "-i", path,
		"-vf", fmt.Sprintf("fps=1/%s,scale='min(768,iw)':-2", strconv.FormatFloat(every, 'f', 2, 64)),
		"-frames:v", strconv.Itoa(n), "-q:v", "5", "-y", pattern); err != nil {
		return nil, err
	}
	paths, _ := filepath.Glob(strings.Replace(pattern, "%02d", "*", 1))
	sort.Strings(paths)
	var out [][]byte
	for _, p := range paths {
		if b, err := readCapped(p, 2<<20); err == nil && len(b) > 0 {
			out = append(out, b)
		}
	}
	return out, nil
}

func readCapped(path string, limit int) ([]byte, error) {
	b, err := os.ReadFile(path) //nolint:gosec // our temp dir
	if err != nil {
		return nil, err
	}
	if len(b) == 0 || len(b) > limit {
		return nil, fmt.Errorf("%s is %d bytes", filepath.Base(path), len(b))
	}
	return b, nil
}

func errorTail(err error) string {
	var re *runError
	if errors.As(err, &re) && re.stderr != "" {
		return lastLine(re.stderr)
	}
	return err.Error()
}

type runError struct {
	err    error
	stderr string
}

func (e *runError) Error() string {
	s := e.err.Error()
	if e.stderr != "" {
		s += ": " + e.stderr
	}
	return s
}

func (e *runError) Unwrap() error { return e.err }

func (y *YtDLP) run(ctx context.Context, timeout time.Duration, bin string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...) //nolint:gosec // fixed tools; the URL is rebuilt from a shortcode and follows "--"
	cmd.Env = toolEnv()
	cmd.WaitDelay = 5 * time.Second
	// yt-dlp starts ffmpeg for -x: run them as a process group and kill the
	// whole group on timeout, or ffmpeg outlives yt-dlp.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	var stdout, stderr bytes.Buffer
	out := &limited{w: &stdout, n: maxToolOutput}
	cmd.Stdout, cmd.Stderr = out, &limited{w: &stderr, n: 4096}
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, &runError{err: fmt.Errorf("timed out after %s: %w", timeout, ctx.Err())}
		}
		return nil, &runError{err: err, stderr: strings.TrimSpace(stderr.String())}
	}
	if out.cut {
		return nil, &runError{err: fmt.Errorf("output over %d bytes", maxToolOutput)}
	}
	return stdout.Bytes(), nil
}

// toolEnv is a minimal environment for the tools, keeping only proxy and
// CA settings (a server behind an outbound proxy needs them).
func toolEnv() []string {
	env := []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.TempDir(), "LANG=C.UTF-8"}
	for _, k := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"} {
		if v, ok := os.LookupEnv(k); ok {
			env = append(env, k+"="+v)
		}
	}
	return env
}

// maxToolOutput bounds yt-dlp's --dump-single-json (a reel's is ~100 KB).
const maxToolOutput = 4 << 20

// blockedHints are yt-dlp messages that mean "needs a login or a human";
// rateHints mean "too many requests, try later".
var (
	blockedHints = regexp.MustCompile(`(?i)login required|log in|cookies|private|not available|empty media response|unable to extract|requested content is not available|401|403`)
	rateHints    = regexp.MustCompile(`(?i)\b429\b|too many requests|rate.?limit|please wait a few minutes`)
)

func classifyYtDLP(err error) error {
	var re *runError
	if errors.As(err, &re) && rateHints.MatchString(re.stderr) {
		return fmt.Errorf("%w (%s)", ErrReelRateLimited, truncate(lastLine(re.stderr), 200))
	}
	if errors.As(err, &re) && blockedHints.MatchString(re.stderr) {
		return fmt.Errorf("%w (%s)", ErrReelBlocked, truncate(lastLine(re.stderr), 200))
	}
	if errors.Is(err, exec.ErrNotFound) {
		return ErrToolMissing
	}
	return fmt.Errorf("yt-dlp failed: %w", err)
}

func lastLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.LastIndexByte(s, '\n'); i >= 0 {
		return strings.TrimSpace(s[i+1:])
	}
	return s
}

// limited keeps the first n bytes written.
type limited struct {
	w   interface{ Write([]byte) (int, error) }
	n   int
	cut bool // more than n bytes were written
}

func (l *limited) Write(p []byte) (int, error) {
	k := min(len(p), l.n)
	if k > 0 {
		_, _ = l.w.Write(p[:k])
		l.n -= k
	}
	l.cut = l.cut || k < len(p)
	return len(p), nil
}
