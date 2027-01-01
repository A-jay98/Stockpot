package httpapi

import (
	"context"
	"net/http"

	"github.com/a-jay98/stockpot/internal/media"
)

// PhotoCleaner is the part of media.Cleaner the API uses.
type PhotoCleaner interface {
	Status(ctx context.Context) (media.CleanupStatus, error)
	RunNow(ctx context.Context) error
}

var _ PhotoCleaner = (*media.Cleaner)(nil)

func noPhotos(ctx context.Context) Problem {
	return problemCtx(ctx, http.StatusServiceUnavailable, CodeNotFound, "The photo cleanup is not available in this build.")
}

// GetAdminPhotos implements StrictServerInterface.
func (s *Server) GetAdminPhotos(ctx context.Context, _ GetAdminPhotosRequestObject) (GetAdminPhotosResponseObject, error) {
	if s.photos == nil {
		p := noPhotos(ctx)
		return GetAdminPhotosdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	st, err := s.photos.Status(ctx)
	if err != nil {
		return nil, err
	}
	out := AdminPhotos{
		Enabled: st.Enabled, GraceDays: st.GraceDays, NextDeleteAt: st.NextDeleteAt,
		Runs: make([]AdminPhotoRun, 0, len(st.Runs)),
	}
	for _, r := range st.Runs {
		run := AdminPhotoRun{
			Id: r.ID, StartedAt: r.StartedAt, FinishedAt: r.FinishedAt,
			StoredFiles: r.StoredFiles, StoredBytes: r.StoredBytes, UnusedPhotos: r.UnusedPhotos, UnusedBytes: r.UnusedBytes,
			Deleted: r.Deleted, FreedBytes: r.FreedBytes, Error: r.Error,
		}
		run.Uses = make([]struct {
			Bytes  int64  `json:"bytes"`
			Photos int64  `json:"photos"`
			Use    string `json:"use"`
		}, len(r.Uses))
		for i, u := range r.Uses {
			run.Uses[i].Use, run.Uses[i].Photos, run.Uses[i].Bytes = u.Use, u.Photos, u.Bytes
		}
		out.Runs = append(out.Runs, run)
	}
	return GetAdminPhotos200JSONResponse(out), nil
}

// RunAdminPhotoCleanup implements StrictServerInterface.
func (s *Server) RunAdminPhotoCleanup(ctx context.Context, _ RunAdminPhotoCleanupRequestObject) (RunAdminPhotoCleanupResponseObject, error) {
	if s.photos == nil {
		p := noPhotos(ctx)
		return RunAdminPhotoCleanupdefaultApplicationProblemPlusJSONResponse{Body: p, StatusCode: p.Status}, nil
	}
	if err := s.photos.RunNow(ctx); err != nil {
		return nil, err
	}
	return RunAdminPhotoCleanup202Response{}, nil
}
