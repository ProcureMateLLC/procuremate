import * as Sentry from '@sentry/nextjs';
import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { getEnv } from '@/lib/env';
import { ORG_UPLOADS_BUCKET } from '@/lib/storage/org-uploads';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * POST /api/cron/prune-archived-images
 *
 * Enforces the image RETENTION WINDOW: deletes archived images (and their index
 * rows) older than their bucket's window, so stored pictures don't grow without
 * bound. Both user-submitted stills and camera snapshots honor the public
 * 30-day default promise:
 *   - org-uploads (shelf-scan originals) → IMAGE_RETENTION_DAYS  (default 30)
 *   - snapshots   (camera/webcam frames) → SNAPSHOT_RETENTION_DAYS (default 30;
 *     the privacy page promises it — this cron is what makes that true).
 *
 * Reviewed camera label transcripts are cleared after CAMERA_LABEL_TEXT_RETENTION_DAYS
 * (default 90); readings still waiting for review are never touched.
 *
 * Deletes via the storage API (`remove`) so the backing file is freed, not just
 * the object row. Gated by CRON_SECRET (same pattern as the other cron routes).
 * Idempotent — a second run in the same window finds nothing to delete.
 *
 * Scheduled in vercel.json: { "path": "/api/cron/prune-archived-images", "schedule": "15 4 * * *" }
 */

// PostgREST `.in()` / storage `.remove()` payloads must stay bounded.
const BATCH = 100;
// Safety cap per bucket per run so one run can't fan out unboundedly; the daily
// schedule drains any backlog over subsequent runs.
const MAX_PER_BUCKET = 5000;

export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-prune-archived-images:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  const env = getEnv();
  const targets = [
    { bucket: ORG_UPLOADS_BUCKET, days: env.IMAGE_RETENTION_DAYS, indexed: true },
    { bucket: env.SUPABASE_STORAGE_BUCKET, days: env.SNAPSHOT_RETENTION_DAYS, indexed: false },
  ];

  return withCronMonitor('prune-archived-images', async () => {
    const sb = createServiceRoleClient();
    const dayMs = 24 * 60 * 60 * 1000;
    const perBucket: Record<string, { removed: number; retained: number; window_days: number }> =
      {};

    for (const { bucket, days, indexed } of targets) {
      const cutoff = new Date(Date.now() - days * dayMs).toISOString();

      // storage.objects is NOT exposed to the PostgREST data API, so read expired
      // keys through a public SECURITY DEFINER RPC (migration 20260723140000)
      // instead of `.schema('storage')` — the latter failed on every run.
      const { data, error } = await sb.rpc('list_expired_storage_objects', {
        p_bucket: bucket,
        p_cutoff: cutoff,
        p_limit: MAX_PER_BUCKET,
      });
      if (error) {
        logger.error('prune-archived-images: list failed', { bucket, message: error.message });
        perBucket[bucket] = { removed: 0, retained: 0, window_days: days };
        continue;
      }

      const names = data ?? [];
      let removed = 0;
      for (let i = 0; i < names.length; i += BATCH) {
        const chunk = names.slice(i, i + BATCH);

        const { error: rmErr } = await sb.storage.from(bucket).remove(chunk);
        if (rmErr) {
          logger.error('prune-archived-images: remove failed', { bucket, message: rmErr.message });
          break;
        }
        removed += chunk.length;
      }

      // Keep the scan_uploads index in step with the org-uploads objects it points
      // at (best-effort — the file is already gone).
      //
      // Reference photos and appearance embeddings were retired in 2026-10.
      // Nothing in org-uploads is exempt from the public retention promise.
      if (indexed && removed > 0) {
        const { data: expiredIndexed, error: listErr } = await sb
          .from('scan_uploads')
          .select('storage_key')
          .eq('storage_bucket', bucket)
          .lt('created_at', cutoff);
        if (listErr) {
          logger.error('prune-archived-images: scan_uploads listing failed', {
            message: listErr.message,
          });
        } else {
          const gone: string[] = [];
          for (const row of expiredIndexed ?? []) {
            gone.push(row.storage_key);
          }
          for (let i = 0; i < gone.length; i += BATCH) {
            const { error: delErr } = await sb
              .from('scan_uploads')
              .delete()
              .eq('storage_bucket', bucket)
              .in('storage_key', gone.slice(i, i + BATCH));
            if (delErr) {
              logger.error('prune-archived-images: scan_uploads cleanup failed', {
                message: delErr.message,
              });
              break;
            }
          }
        }
      }

      perBucket[bucket] = { removed, retained: 0, window_days: days };
    }

    let labelTextRedacted = 0;
    const labelCutoff = new Date(
      Date.now() - env.CAMERA_LABEL_TEXT_RETENTION_DAYS * dayMs,
    ).toISOString();
    try {
      for (let batch = 0; batch < 10; batch++) {
        const { data, error } = await sb.rpc('redact_camera_label_text', {
          p_before: labelCutoff,
          p_limit: 1000,
        });
        if (error) throw error;
        const redacted = data ?? 0;
        labelTextRedacted += redacted;
        if (redacted < 1000) break;
      }
    } catch (error) {
      const message =
        error && typeof error === 'object' && 'message' in error
          ? String(error.message)
          : 'Redaction failed';
      logger.error('prune-archived-images: label text redaction failed', { message });
      // The privacy page promises the clearing, so a failure must open an issue.
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : '';
      Sentry.captureException(new Error('prune-archived-images: label text redaction failed'), {
        tags: { cron: 'prune-archived-images', ...(code ? { pg_code: code } : {}) },
      });
    }
    return ok({ perBucket, labelTextRedacted });
  });
}

// Vercel Cron invokes scheduled paths with GET — alias so the schedule entry works.
export { POST as GET };
