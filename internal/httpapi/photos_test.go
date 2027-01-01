package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/a-jay98/stockpot/internal/media"
)

type fakePhotos struct{ runs int }

func (*fakePhotos) Status(context.Context) (media.CleanupStatus, error) {
	now := time.Now()
	return media.CleanupStatus{Enabled: true, GraceDays: 30, NextDeleteAt: &now, Runs: []media.CleanupRun{{
		ID: uuid.New(), StartedAt: now, FinishedAt: now, StoredFiles: 9, UnusedPhotos: 2,
		Uses: []media.UseCount{{Use: "Recipes", Photos: 3, Bytes: 42}},
	}}}, nil
}

func (f *fakePhotos) RunNow(context.Context) error { f.runs++; return nil }

func TestPhotosAdmin(t *testing.T) {
	f := &fakePhotos{}
	paths := [][2]string{{http.MethodGet, "/api/v1/admin/photos"}, {http.MethodPost, "/api/v1/admin/photos/run"}}
	closed := newHandler(t, NewServer(Deps{Photos: f}), Options{PublicURL: testOrigin})
	for _, p := range paths {
		if rec := do(closed, llmRequest(t, p[0], p[1], "")); rec.Code != http.StatusUnauthorized {
			t.Errorf("%v signed out: %d", p, rec.Code)
		}
	}
	h := newHandler(t, NewServer(Deps{Photos: f}), Options{PublicURL: testOrigin, Authorizer: allowAll{}})
	rec := do(h, llmRequest(t, paths[0][0], paths[0][1], ""))
	var got AdminPhotos
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("%d %s %v", rec.Code, rec.Body, err)
	}
	if !got.Enabled || got.GraceDays != 30 || got.NextDeleteAt == nil || len(got.Runs) != 1 || got.Runs[0].UnusedPhotos != 2 || got.Runs[0].Uses[0].Bytes != 42 {
		t.Errorf("%+v", got)
	}
	if rec := do(h, llmRequest(t, paths[1][0], paths[1][1], "")); rec.Code != http.StatusAccepted || f.runs != 1 {
		t.Errorf("run: %d %d", rec.Code, f.runs)
	}
}
