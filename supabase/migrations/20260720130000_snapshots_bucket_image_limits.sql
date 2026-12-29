-- 20260720130000_snapshots_bucket_image_limits.sql
-- Standardize the `snapshots` bucket config to match `org-uploads`: images only
-- and an 8 MB cap. Everything written to snapshots is a JPEG camera frame
-- (webcam-snapshot + agent thumbnails routes, both contentType image/jpeg), so a
-- type/size limit just stops a malformed or oversized upload from landing —
-- previously it was Unset (256 MB) / Any. Idempotent (a plain UPDATE).
update storage.buckets
set file_size_limit = 8 * 1024 * 1024,
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
where id = 'snapshots';
