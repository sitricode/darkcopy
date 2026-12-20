package handler

import (
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/cymerz/darkcopy/internal/file"
	"github.com/cymerz/darkcopy/internal/paste"
	"github.com/go-chi/chi/v5"
)

func (h *FileHandler) SetUploadSessions(s file.UploadSessions) { h.sessions = s }

func decodeSession(w http.ResponseWriter, r *http.Request) (presignUploadRequest, time.Duration, bool) {
	var input struct {
		presignUploadRequest
		Size *int64 `json:"size"`
	}
	invalid := func() (presignUploadRequest, time.Duration, bool) {
		writeJSON(w, 400, errorResponse{Error: "Invalid upload session metadata", Code: "INVALID_SESSION", Status: 400})
		return presignUploadRequest{}, 0, false
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	d.DisallowUnknownFields()
	if d.Decode(&input) != nil || d.Decode(new(any)) != io.EOF {
		return invalid()
	}
	req := input.presignUploadRequest
	if input.Size != nil {
		if req.SizeBytes != 0 && req.SizeBytes != *input.Size {
			return invalid()
		}
		req.SizeBytes = *input.Size
	}
	if req.Visibility == "" {
		req.Visibility = "unlisted"
	}
	if req.MIMEType == "" {
		req.MIMEType = "application/octet-stream"
	}
	media, _, err := mime.ParseMediaType(req.MIMEType)
	if err != nil || !strings.Contains(media, "/") || len(media) > 100 {
		return invalid()
	}
	req.MIMEType = media
	if !isValidVisibility(req.Visibility) || strings.TrimSpace(req.Filename) == "" || len(req.Filename) > 255 || strings.ContainsAny(req.Filename, "\x00\r\n") {
		return invalid()
	}
	if req.Visibility == "password_protected" && (strings.TrimSpace(req.Password) == "" || len(req.Password) > 72) {
		return invalid()
	}
	if req.Visibility != "password_protected" && req.Password != "" {
		return invalid()
	}
	if minutes, err := strconv.ParseInt(req.ExpiresIn, 10, 64); err == nil && minutes > int64((1<<63-1)/time.Minute) {
		return invalid()
	}
	ttl, err := parseExpiryDuration(req.ExpiresIn)
	if err != nil || (ttl != file.NeverExpires && ttl < time.Microsecond && req.ExpiresIn != "") {
		return invalid()
	}
	return req, ttl, true
}

type sessionStarter interface {
	StartUpload(context.Context, file.UploadSessions, paste.RegisterFileRequest) (string, string, error)
}

func (h *FileHandler) startSession(w http.ResponseWriter, r *http.Request, req presignUploadRequest, ttl time.Duration) {
	starter, ok := h.fileService.(sessionStarter)
	if !ok || h.sessions == nil || !h.fileService.SupportsUploadPresigning() {
		writeJSON(w, 503, errorResponse{Error: "Direct upload unavailable", Code: "DIRECT_UPLOAD_UNAVAILABLE", Status: 503})
		return
	}
	slug, target, err := starter.StartUpload(r.Context(), h.sessions, paste.RegisterFileRequest{Filename: req.Filename, Size: req.SizeBytes, MIMEType: req.MIMEType, Visibility: paste.Visibility(req.Visibility), Password: req.Password, ExpiresIn: ttl})
	if err != nil {
		handleFileServiceError(w, err)
		return
	}
	base := getBaseURL(r)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusAccepted, map[string]any{"slug": slug, "upload_url": target, "mime_type": req.MIMEType, "share_url": base + "/f/" + slug, "status_url": base + "/api/upload/status/" + slug, "status": "pending", "expires_in": int(file.DefaultPresignExpiry / time.Second)})
}

func (h *FileHandler) UploadStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	slug := chi.URLParam(r, "slug")
	if h.sessions == nil {
		http.NotFound(w, r)
		return
	}
	state, err := h.sessions.UploadStatus(r.Context(), slug)
	if err != nil {
		writeJSON(w, 503, errorResponse{Error: "Status unavailable", Code: "STATUS_UNAVAILABLE", Status: 503})
		return
	}
	if state == "" {
		writeJSON(w, 404, errorResponse{Error: "Upload not found", Code: "NOT_FOUND", Status: 404})
		return
	}
	if state == "pending" {
		w.Header().Set("Retry-After", "5")
	}
	writeJSON(w, 200, map[string]string{"status": state, "slug": slug, "share_url": getBaseURL(r) + "/f/" + slug})
}
