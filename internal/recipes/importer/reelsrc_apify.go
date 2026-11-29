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
	"regexp"
	"strings"

	"github.com/a-jay98/stockpot/internal/settings"
)

// Apify's Instagram scraper (paid, with a monthly free credit) reads public
// posts from its own network: caption and video URLs. It is the fallback
// when Instagram won't answer the server. Delete this file and its line in
// app.go to drop it.

// Apify settings (Admin → Recipes).
var (
	SettingApifyToken = settings.Define(settings.Def[string]{
		Key:         "recipes.apify_token",
		Secret:      true,
		Description: "Apify API token for reading Instagram posts when Instagram rate-limits the server (paid per result; Apify's free plan includes monthly credit). Empty: off.",
	})
	SettingApifyActor = settings.Define(settings.Def[string]{
		Key:     "recipes.apify_actor",
		Default: "apify~instagram-scraper",
		Validate: func(v string) error {
			if !apifyActor.MatchString(v) {
				return errors.New("an actor id like apify~instagram-scraper")
			}
			return nil
		},
		Description: "Apify actor that scrapes an Instagram post (input directUrls; output caption, videoUrl, childPosts).",
	})
)

var apifyActor = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,100}~[A-Za-z0-9_.-]{1,100}$`)

// apifyBase is Apify's API; tests point it elsewhere.
var apifyBase = "https://api.apify.com"

// Apify is a ReelSource backed by an Apify actor.
type Apify struct {
	Settings *settings.Store
	// Fetcher downloads the videos from Instagram's CDN.
	Fetcher *Fetcher
	Client  *http.Client
}

// Name implements ReelSource.
func (a *Apify) Name() string { return "apify" }

// Ready implements ReelSource.
func (a *Apify) Ready() bool { return SettingApifyToken.Get(a.Settings) != "" }

type apifyPost struct {
	Type          string `json:"type"`
	Caption       string `json:"caption"`
	VideoURL      string `json:"videoUrl"`
	DisplayURL    string `json:"displayUrl"`
	OwnerUsername string `json:"ownerUsername"`
	Error         string `json:"error"`
	ErrorDesc     string `json:"errorDescription"`
	ChildPosts    []struct {
		Type     string `json:"type"`
		VideoURL string `json:"videoUrl"`
	} `json:"childPosts"`
}

// Fetch implements ReelSource: caption and, if asked, videos.
func (a *Apify) Fetch(ctx context.Context, link, dir string, media bool) (*ReelMeta, error) {
	input, _ := json.Marshal(map[string]any{
		"directUrls": []string{link}, "resultsType": "posts", "resultsLimit": 1, "addParentData": false,
	})
	endpoint := apifyBase + "/v2/acts/" + url.PathEscape(SettingApifyActor.Get(a.Settings)) + "/run-sync-get-dataset-items?timeout=180"
	ctx, cancel := context.WithTimeout(ctx, sourceTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(input))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+SettingApifyToken.Get(a.Settings))
	client := a.Client
	if client == nil {
		client = &http.Client{Timeout: sourceTimeout}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("apify: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, fmt.Errorf("apify: %w", err)
	}
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("apify: HTTP %d: %s", resp.StatusCode, truncate(strings.TrimSpace(string(raw)), 200))
	}
	var posts []apifyPost
	if err := json.Unmarshal(raw, &posts); err != nil {
		return nil, fmt.Errorf("apify: unreadable reply: %w", err)
	}
	if len(posts) == 0 {
		return nil, errors.New("apify: no result")
	}
	p := posts[0]
	if p.Error != "" {
		return nil, fmt.Errorf("apify: %s %s", p.Error, truncate(p.ErrorDesc, 200))
	}
	meta := &ReelMeta{Caption: capText(strings.TrimSpace(p.Caption), maxCaptionRunes), Uploader: p.OwnerUsername}
	if u, err := url.Parse(p.DisplayURL); err == nil && u.Scheme == "https" {
		meta.Thumbnail = p.DisplayURL
	}
	if !media || a.Fetcher == nil {
		return meta, nil
	}
	var videos []string
	for _, c := range p.ChildPosts {
		if c.VideoURL != "" {
			videos = append(videos, c.VideoURL)
		}
	}
	if len(videos) == 0 && p.VideoURL != "" {
		videos = []string{p.VideoURL}
	}
	for i, v := range videos[:min(len(videos), maxReelItems)] {
		if err := a.Fetcher.DownloadVideo(ctx, v, itemPath(dir, i+1)); err != nil {
			// The caption is still worth having.
			return meta, fmt.Errorf("apify: video %d: %w", i+1, err)
		}
	}
	return meta, nil
}
