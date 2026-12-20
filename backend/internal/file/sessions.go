package file

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/cymerz/darkcopy/internal/access"
	"github.com/cymerz/darkcopy/internal/paste"
)

// PendingUpload contains no plaintext password or signed URL.
type PendingUpload struct {
	Slug, Key, Provider, Filename, MIME, Visibility, PasswordHash string
	Size                                                          int64
	TTL                                                           time.Duration
}

type UploadSessions interface {
	StageUpload(context.Context, PendingUpload) error
	UploadStatus(context.Context, string) (string, error)
	ClaimUploads(context.Context) ([]PendingUpload, error)
	ActivateUpload(context.Context, PendingUpload) error
	ExpireSessions(context.Context) error
}

func (s *Service) StartUpload(ctx context.Context, store UploadSessions, req paste.RegisterFileRequest) (string, string, error) {
	var hash string
	if req.Visibility == paste.VisibilityPasswordProtected {
		if req.Password == "" {
			return "", "", ErrPasswordRequired
		}
		var err error
		hash, err = access.HashPassword(req.Password)
		if err != nil {
			return "", "", err
		}
	}
	slug, key, target, err := s.presignPut(ctx, req.Filename, req.MIMEType, req.Size, true)
	if err != nil {
		return "", "", err
	}
	job := PendingUpload{Slug: slug, Key: key, Filename: sanitizeFilename(req.Filename), MIME: req.MIMEType, Size: req.Size, Visibility: string(req.Visibility), PasswordHash: hash, TTL: req.ExpiresIn}
	if job.TTL == 0 {
		job.TTL = DefaultExpiryDuration
	}
	if tracker, ok := s.storage.(StorageProviderTracker); ok {
		job.Provider = tracker.GetProviderName(key)
	}
	if err := store.StageUpload(ctx, job); err != nil {
		return "", "", err
	}
	return slug, target, nil
}

// Check only the original PUT destination, even after a provider reorder.
func (s *Service) verifyUpload(ctx context.Context, job PendingUpload) (bool, error) {
	storage := s.storage
	if multi, ok := storage.(*MultiS3Storage); ok {
		storage = nil
		for i, name := range multi.names {
			if name == job.Provider {
				storage = multi.providers[i]
				break
			}
		}
		if storage == nil {
			return false, fmt.Errorf("upload provider unavailable")
		}
	} else if job.Provider != "" {
		return false, fmt.Errorf("upload provider unavailable")
	}
	size, err := storage.Head(ctx, job.Key)
	if err != nil {
		return false, err
	}
	return size == job.Size, nil
}

// ReconcileUploads claims a bounded batch. Missing objects are normal while PUT
// is in flight. A failed check or worker restart leaves the next retry durable.
func (s *Service) ReconcileUploads(ctx context.Context, store UploadSessions) error {
	jobs, err := store.ClaimUploads(ctx)
	if err != nil {
		return err
	}
	results := make(chan error, len(jobs))
	for _, job := range jobs {
		go func() {
			check, cancel := context.WithTimeout(ctx, 8*time.Second)
			defer cancel()
			ready, err := s.verifyUpload(check, job)
			if err != nil || !ready {
				// A missing key is expected before the client finishes its PUT.
				var response interface{ HTTPStatusCode() int }
				if errors.As(err, &response) && response.HTTPStatusCode() == 404 {
					err = nil
				}
				results <- err
				return
			}
			results <- store.ActivateUpload(check, job)
		}()
	}
	var first error
	for range jobs {
		if err := <-results; err != nil && first == nil {
			first = err
		}
	}
	return first
}

func (s *Service) RunUploadWorker(ctx context.Context, store UploadSessions) {
	ticks := time.NewTicker(time.Second)
	defer ticks.Stop()
	cleanup := time.NewTicker(time.Minute)
	defer cleanup.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticks.C:
			if err := s.ReconcileUploads(ctx, store); err != nil && ctx.Err() == nil {
				slog.Error("Upload reconciliation failed; retry scheduled")
			}
		case <-cleanup.C:
			if err := store.ExpireSessions(ctx); err != nil && ctx.Err() == nil {
				slog.Error("Upload session expiry failed")
			}
		}
	}
}
