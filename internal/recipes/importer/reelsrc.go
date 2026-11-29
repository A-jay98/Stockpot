package importer

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Reel sources besides yt-dlp. YtDLP.Read tries Pre sources for the videos
// before going to Instagram itself, and Post sources when Instagram didn't
// answer. Each source lives in its own file (reelsrc_<name>.go) with its own
// settings and is wired in app.go, so one that stops working is deleted with
// its file and one line there.

// ReelSource is another way to get an Instagram post.
type ReelSource interface {
	// Name is shown in the import log.
	Name() string
	// Ready reports whether the source is configured.
	Ready() bool
	// Fetch downloads the post's videos into dir as item-<n>.<ext> (n from 1)
	// when media is true, and returns the post's metadata when the source
	// has it (nil when not).
	Fetch(ctx context.Context, link, dir string, media bool) (*ReelMeta, error)
}

// ReelMeta is what a source knows about a post besides its videos.
type ReelMeta struct {
	Caption, Title, Uploader, Thumbnail string
}

const (
	videoTimeout  = 3 * time.Minute
	sourceTimeout = 4 * time.Minute
)

// ErrNotVideo means a media URL didn't answer with a video.
var ErrNotVideo = errors.New("not a video")

// DownloadVideo saves a public video URL to path, through the same address
// checks as page fetches, up to maxVideoBytes.
func (f *Fetcher) DownloadVideo(ctx context.Context, raw, path string) error {
	return download(ctx, f.client, raw, path)
}

// download saves raw to path with client (the hardened fetcher's, or a
// plain one for an admin-configured host).
func download(ctx context.Context, client *http.Client, raw, path string) error {
	u, err := ParseURL(raw)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, videoTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return ErrBadURL
	}
	req.Header.Set("User-Agent", fetchUserAgent)
	req.Header.Set("Accept", "video/mp4,video/*;q=0.9,*/*;q=0.1")
	resp, err := client.Do(req)
	if err != nil {
		return classifyTransport(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode/100 != 2 {
		return &StatusError{Status: resp.StatusCode}
	}
	mt, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if mt = strings.ToLower(mt); !strings.HasPrefix(mt, "video/") && !strings.HasPrefix(mt, "audio/") &&
		mt != "application/octet-stream" && mt != "binary/octet-stream" && mt != "" {
		return fmt.Errorf("%w: %s", ErrNotVideo, mt)
	}
	if resp.ContentLength > maxVideoBytes {
		return ErrTooLarge
	}
	out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600) //nolint:gosec // our temp dir
	if err != nil {
		return err
	}
	n, err := io.Copy(out, io.LimitReader(resp.Body, maxVideoBytes+1))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > maxVideoBytes {
		err = ErrTooLarge
	}
	if err != nil {
		_ = os.Remove(path)
		return err
	}
	return nil
}

// itemPath is where a source saves video n (from 1).
func itemPath(dir string, n int) string {
	return filepath.Join(dir, fmt.Sprintf("item-%d.mp4", n))
}

// hasVideos reports whether dir holds downloaded videos.
func hasVideos(dir string) bool {
	files, _ := filepath.Glob(filepath.Join(dir, "item-*"))
	return len(files) > 0
}
