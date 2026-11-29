package importer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/a-jay98/stockpot/internal/settings"
)

// Cobalt (https://github.com/imputnet/cobalt) is a free, open-source media
// downloader with a JSON API: a community instance or one run next to
// Stockpot. It gives the post's videos, not its caption, so it runs before
// yt-dlp and spares Instagram the video downloads. Delete this file and its
// line in app.go to drop it.

// Cobalt settings (Admin → Recipes).
var (
	SettingCobaltURL = settings.Define(settings.Def[string]{
		Key:     "recipes.cobalt_url",
		Default: "",
		Validate: func(v string) error {
			if v == "" {
				return nil
			}
			u, err := url.Parse(v)
			if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
				return errors.New("enter the instance's base URL, e.g. https://cobalt.example.com/")
			}
			return nil
		},
		Description: "Base URL of a cobalt instance (free, open-source downloader) to fetch Instagram videos from before asking Instagram directly. Empty: off.",
	})
	SettingCobaltKey = settings.Define(settings.Def[string]{
		Key:         "recipes.cobalt_api_key",
		Secret:      true,
		Description: "API key for the cobalt instance, if it requires one (sent as Authorization: Api-Key …).",
	})
)

// Cobalt is a ReelSource backed by a cobalt instance.
type Cobalt struct {
	Settings *settings.Store
	// Fetcher downloads media hosted elsewhere (Instagram's CDN); media the
	// instance serves itself ("tunnel") comes through Client, since the
	// instance is configured by the admin and may be on the local network.
	Fetcher *Fetcher
	Client  *http.Client
}

// Name implements ReelSource.
func (c *Cobalt) Name() string { return "cobalt" }

// Ready implements ReelSource.
func (c *Cobalt) Ready() bool { return SettingCobaltURL.Get(c.Settings) != "" }

type cobaltReply struct {
	Status string `json:"status"`
	URL    string `json:"url"`
	Picker []struct {
		Type string `json:"type"`
		URL  string `json:"url"`
	} `json:"picker"`
	Error struct {
		Code string `json:"code"`
	} `json:"error"`
}

// Fetch implements ReelSource: videos only.
func (c *Cobalt) Fetch(ctx context.Context, link, dir string, media bool) (*ReelMeta, error) {
	if !media {
		return nil, nil
	}
	base, err := url.Parse(SettingCobaltURL.Get(c.Settings))
	if err != nil {
		return nil, err
	}
	body, _ := json.Marshal(map[string]string{"url": link, "videoQuality": "720", "downloadMode": "auto"})
	ctx, cancel := context.WithTimeout(ctx, sourceTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base.String(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	if key := SettingCobaltKey.Get(c.Settings); key != "" {
		req.Header.Set("Authorization", "Api-Key "+key)
	}
	resp, err := c.client().Do(req)
	if err != nil {
		return nil, fmt.Errorf("cobalt: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("cobalt: %w", err)
	}
	var r cobaltReply
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, fmt.Errorf("cobalt: HTTP %d, unreadable reply", resp.StatusCode)
	}
	var urls []string
	switch r.Status {
	case "redirect", "tunnel":
		urls = []string{r.URL}
	case "picker":
		for _, p := range r.Picker {
			if p.Type == "video" || p.Type == "gif" {
				urls = append(urls, p.URL)
			}
		}
	case "error":
		if strings.Contains(r.Error.Code, "rate") {
			return nil, fmt.Errorf("%w (cobalt: %s)", ErrReelRateLimited, r.Error.Code)
		}
		return nil, fmt.Errorf("cobalt: %s", r.Error.Code)
	default:
		return nil, fmt.Errorf("cobalt: status %q (HTTP %d)", r.Status, resp.StatusCode)
	}
	if len(urls) == 0 {
		return nil, errors.New("cobalt: no videos in the post")
	}
	for i, u := range urls[:min(len(urls), maxReelItems)] {
		if err := c.download(ctx, base, u, itemPath(dir, i+1)); err != nil {
			return nil, fmt.Errorf("cobalt: video %d: %w", i+1, err)
		}
	}
	return nil, nil
}

func (c *Cobalt) client() *http.Client {
	if c.Client != nil {
		return c.Client
	}
	return &http.Client{Timeout: sourceTimeout}
}

// download takes media from the instance itself with the plain client and
// anything else through the hardened fetcher.
func (c *Cobalt) download(ctx context.Context, base *url.URL, raw, path string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return ErrBadURL
	}
	if u.Scheme == base.Scheme && u.Host == base.Host {
		return download(ctx, c.client(), raw, path)
	}
	if c.Fetcher == nil {
		return ErrBlockedAddress
	}
	return c.Fetcher.DownloadVideo(ctx, raw, path)
}
