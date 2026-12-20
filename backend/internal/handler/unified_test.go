package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cymerz/darkcopy/internal/db"
	"github.com/cymerz/darkcopy/internal/file"
	"github.com/cymerz/darkcopy/internal/urlgen"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestUnifiedRejectsInvalidSessions(t *testing.T) {
	h := NewFileHandler(&mockFileService{}, nil)
	for _, body := range []string{
		`{"size":7}`,
		`{"filename":"x","size":1,"password":"oops"}`,
		`{"filename":"x","size":1,"expires_in":"1000000000"}`,
		`{"filename":"a","size":7,"visibility":"password_protected"}`,
		`{"filename":"a","size":7,"visibility":"unknown"}`,
		`{"filename":"a","size":7,"expires_in":"bad"}`,
		`{"filename":"a","size":7,"size_bytes":8}`,
		`{"filename":"a","size":7} {}`} {
		req := httptest.NewRequest("POST", "/upload", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
		w := httptest.NewRecorder()
		h.HandleUpload(w, req)
		if w.Code != 400 || !strings.Contains(w.Body.String(), "INVALID_SESSION") {
			t.Errorf("unexpected response: %d %s", w.Code, w.Body.String())
		}
	}
}

func TestUnifiedPostgres(t *testing.T) {
	dsn := os.Getenv("DARKCOPY_TEST_UPLOAD_DSN")
	if dsn == "" {
		t.Skip("requires disposable PostgreSQL")
	}
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	root, err := pgxpool.New(ctx, dsn)
	must(err)
	defer root.Close()
	schema := fmt.Sprintf("upload_test_%d", time.Now().UnixNano())
	_, err = root.Exec(ctx, "CREATE SCHEMA "+schema)
	must(err)
	defer root.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE")
	cfg := root.Config()
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	must(err)
	defer pool.Close()
	must(db.RunMigrations(ctx, pool))
	repo := db.NewFileRepo(pool, pool)
	var size atomic.Int64
	var checks atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/direct/test.bin") {
			t.Error("unexpected key")
			w.WriteHeader(400)
			return
		}
		switch r.Method {
		case "PUT":
			if r.Header.Get("Content-Type") != "application/octet-stream" || r.URL.Query().Get("X-Amz-Signature") == "" {
				t.Error("invalid PUT")
			}
			n, e := io.Copy(io.Discard, r.Body)
			if e != nil {
				t.Error(e)
			}
			size.Store(n)
		case "HEAD":
			checks.Add(1)
			n := size.Load()
			if n == 0 {
				w.WriteHeader(404)
				return
			}
			w.Header().Set("Content-Length", fmt.Sprint(n))
		default:
			t.Error("unexpected storage method")
		}
	}))
	defer srv.Close()
	storage, err := file.NewS3Storage("bucket", "us-east-1", srv.URL, "fixture", "fixture")
	must(err)
	service := func() *file.Service { return file.NewService(repo, storage, urlgen.NewGenerator(db.SlugExists(pool))) }
	svc := service()
	h := NewFileHandler(svc, nil)
	h.SetUploadSessions(repo)
	r := chi.NewRouter()
	RegisterFileRoutes(r, h)
	call := func(method, path, body string, code int) map[string]any {
		t.Helper()
		req := httptest.NewRequest(method, "https://example.test"+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != code {
			t.Fatalf("%d: %s", rec.Code, rec.Body)
		}
		var result map[string]any
		must(json.Unmarshal(rec.Body.Bytes(), &result))
		return result
	}
	session := call("POST", "/upload", `{"filename":"test.bin","size":4,"visibility":"password_protected","password":"test1234","expires_in":"60"}`, 202)
	slug := session["slug"].(string)
	path := "/upload/status/" + slug
	if session["status_url"] != "https://example.test/api"+path || session["share_url"] != "https://example.test/f/"+slug || session["expires_in"] != float64(3600) || session["status"] != "pending" {
		t.Fatal("invalid session")
	}
	exists, err := db.SlugExists(pool)(ctx, slug)
	must(err)
	if !exists {
		t.Fatal("slug not reserved")
	}
	due := func() { _, err := pool.Exec(ctx, "UPDATE pending_uploads SET next_check=now()"); must(err) }
	for _, n := range []int64{0, 3} {
		size.Store(n)
		due()
		must(svc.ReconcileUploads(ctx, repo))
		status := call("GET", path, "", 200)
		if status["status"] != "pending" || len(status) != 3 {
			t.Fatal(status)
		}
	}
	if checks.Load() != 2 {
		t.Fatal("missing HEAD checks")
	}
	req, err := http.NewRequest("PUT", session["upload_url"].(string), strings.NewReader("data"))
	must(err)
	req.Header.Set("Content-Type", session["mime_type"].(string))
	res, err := srv.Client().Do(req)
	must(err)
	res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal(res.StatusCode)
	}
	due()
	workerCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); service().RunUploadWorker(workerCtx, repo) }()
	defer func() { cancel(); <-done }()
	deadline := time.Now().Add(5 * time.Second)
	for call("GET", path, "", 200)["status"] != "active" {
		if time.Now().After(deadline) {
			t.Fatal("not activated")
		}
		time.Sleep(100 * time.Millisecond)
	}
	must(svc.ReconcileUploads(ctx, repo))
	var count int
	must(pool.QueryRow(ctx, `SELECT count(*) FROM files WHERE slug=$1 AND visibility='password_protected' AND password_hash <> 'test1234' AND size_bytes=4 AND expires_at-created_at=interval '1 hour'`, slug).Scan(&count))
	if count != 1 {
		t.Fatal("incorrect publication")
	}
	other := call("POST", "/upload", `{"filename":"test.bin","size_bytes":4}`, 202)
	_, err = pool.Exec(ctx, "UPDATE pending_uploads SET deadline=now()")
	must(err)
	must(repo.ExpireSessions(ctx))
	call("GET", "/upload/status/"+other["slug"].(string), "", 404)
}

type stagedSession struct {
	file.UploadSessions
	job file.PendingUpload
}

func (s *stagedSession) StageUpload(_ context.Context, j file.PendingUpload) error {
	s.job = j
	return nil
}

func TestUnifiedDefaultSession(t *testing.T) {
	storage, err := file.NewS3Storage("bucket", "us-east-1", "https://storage.invalid", "fixture", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	svc := file.NewService(nil, storage, urlgen.NewGenerator(func(context.Context, string) (bool, error) { return false, nil }))
	store := new(stagedSession)
	h := NewFileHandler(svc, nil)
	h.SetUploadSessions(store)
	req := httptest.NewRequest("POST", "/upload", strings.NewReader(`{"filename":"sample.bin","size_bytes":10}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.HandleUpload(rec, req)
	j := store.job
	if rec.Code != 202 || j.Size != 10 || j.Visibility != "unlisted" || j.MIME != "application/octet-stream" || j.TTL != file.DefaultExpiryDuration || j.Key != "uploads/"+j.Slug+"/direct/sample.bin" || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("unexpected defaults", rec.Code, j)
	}
}
