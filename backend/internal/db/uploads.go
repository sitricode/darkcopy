package db

import (
	"context"

	"github.com/cymerz/darkcopy/internal/file"
)

func (r *FileRepo) StageUpload(ctx context.Context, j file.PendingUpload) error {
	_, err := r.writePool.Exec(ctx, `INSERT INTO pending_uploads
 (slug,storage_key,storage_provider,filename,mime_type,size_bytes,visibility,password_hash,ttl_us)
 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, j.Slug, j.Key, nilIfEmpty(j.Provider), j.Filename, j.MIME, j.Size, j.Visibility, nilIfEmpty(j.PasswordHash), j.TTL.Microseconds())
	return err
}

func (r *FileRepo) UploadStatus(ctx context.Context, slug string) (string, error) {
	var state string
	err := r.writePool.QueryRow(ctx, `SELECT CASE
 WHEN EXISTS(SELECT 1 FROM pending_uploads WHERE slug=$1 AND deadline>now()) THEN 'pending'
 WHEN EXISTS(SELECT 1 FROM files WHERE slug=$1 AND storage_key LIKE 'uploads/' || slug || '/direct/%' AND (expires_at IS NULL OR expires_at>now())) THEN 'active'
 ELSE '' END`, slug).Scan(&state)
	return state, err
}

// Reserve work without holding a DB transaction open during S3 requests.
func (r *FileRepo) ClaimUploads(ctx context.Context) ([]file.PendingUpload, error) {
	rows, err := r.writePool.Query(ctx, `WITH due AS (
 SELECT slug FROM pending_uploads WHERE next_check<=now() AND deadline>now()
 ORDER BY next_check LIMIT 12 FOR UPDATE SKIP LOCKED
 ) UPDATE pending_uploads p SET attempts=attempts+1,
 next_check=now()+CASE WHEN deadline < now()+interval '23 hours'
 THEN interval '10 minutes'
 ELSE make_interval(secs=>least(60, 3 * power(2,least(attempts,5)))) END
 FROM due WHERE p.slug=due.slug RETURNING p.slug,p.storage_key,coalesce(p.storage_provider,''),p.size_bytes`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var jobs []file.PendingUpload
	for rows.Next() {
		var j file.PendingUpload
		if err := rows.Scan(&j.Slug, &j.Key, &j.Provider, &j.Size); err != nil {
			return nil, err
		}
		jobs = append(jobs, j)
	}
	return jobs, rows.Err()
}

// A single statement consumes a pending row and publishes its metadata. If
// insertion fails the deletion rolls back; stale duplicate checks are no-ops.
func (r *FileRepo) ActivateUpload(ctx context.Context, j file.PendingUpload) error {
	result, err := r.writePool.Exec(ctx, `WITH done AS (
 DELETE FROM pending_uploads WHERE slug=$1 AND storage_key=$2 AND size_bytes=$3 AND deadline>now() RETURNING *
 ) INSERT INTO files (slug,storage_key,storage_provider,filename,mime_type,size_bytes,visibility,password_hash,expires_at)
 SELECT slug,storage_key,storage_provider,filename,mime_type,size_bytes,visibility,password_hash,
 CASE WHEN ttl_us>0 THEN now()+ttl_us*interval '1 microsecond' END FROM done`, j.Slug, j.Key, j.Size)
	if err == nil && result.RowsAffected() > 0 && r.rdb != nil {
		r.rdb.Del(ctx, "file:recent")
	}
	return err
}

func (r *FileRepo) ExpireSessions(ctx context.Context) error {
	_, err := r.writePool.Exec(ctx, `DELETE FROM pending_uploads WHERE deadline<=now()`)
	return err
}
