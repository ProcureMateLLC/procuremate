import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import {
  parseShelfItems,
  ShelfParseEmptyError,
  ShelfParseIncompleteError,
} from '@/lib/vision/shelf-parse';
import type { ParsedItemRow } from '@/lib/claude/parse-items-json';
import { topCatalogMatch, type CatalogSuggestion } from '@/lib/inventory/catalog-match';
import { canonicalCodes, type VisionItem } from '@/lib/vision/normalize';
import { dedupeSameShelfItems } from '@/lib/vision/dedupe';
import { archiveScanImage } from '@/lib/storage/archive-scan';
import { BASE64_BODY_BUDGET_BYTES } from '@/lib/uploads/limits';

export const dynamic = 'force-dynamic';
// Multi-frame vision fan-out can run long; make the ceiling
// explicit rather than depending on the platform default.
export const maxDuration = 300;

/**
 * Batch / video product scan: identify products across MANY frames in one call
 * (multi-image upload, or a video the CLIENT sampled into frames — we don't run
 * ffmpeg server-side). Each frame uses the shared Claude reader; results are returned
 * both flat (`items`) and grouped per frame (`scans`), with a catalog suggestion
 * + canonical codes per item, for confirm/edit/reject.
 */

// Bound the fan-out: frames per call and total catalog lookups.
const MAX_FRAMES = 12;
const MAX_ITEMS_TOTAL = 60;
const CONCURRENCY = 4;

const schema = z.object({
  images: z
    .array(
      z.object({
        // The whole JSON body has to fit the function body limit, so one frame
        // can at most fill that budget. The old cap here was 11.5 MB — roughly
        // 2.5x what the platform will accept — so a batch of 3+ downscaled
        // photos was rejected at the edge before this handler ever ran.
        image_base64: z.string().min(1).max(BASE64_BODY_BUDGET_BYTES),
        // Older clients only sampled JPEG. New still-photo batches preserve MIME.
        mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']).default('image/jpeg'),
        frame_time_ms: z.number().int().nonnegative().optional(),
      }),
    )
    .min(1)
    .max(MAX_FRAMES)
    .refine(
      (images) => images.reduce((n, i) => n + i.image_base64.length, 0) <= BASE64_BODY_BUDGET_BYTES,
      { message: 'Too many frames in one request — send them in smaller batches.' },
    ),
  source: z
    .enum(['image_upload', 'image_batch_upload', 'video_upload', 'phone_upload'])
    .default('image_batch_upload'),
});

interface BatchScanItem extends VisionItem {
  suggestion: CatalogSuggestion | null;
  canonical_codes: string[];
}

interface BatchScan {
  image_index: number;
  frame_time_ms?: number;
  items: BatchScanItem[];
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;
    // Every frame is a paid vision call metered against the org's AI credit.
    const noCredit = await assertAiCredit(session.organizationId);
    if (noCredit) return noCredit;

    const { images, source } = schema.parse(await req.json());
    const supabase = await createClient();

    // Archive every frame in the SAME request that scans them (parallel to
    // Claude, awaited below) so every uploaded picture is stored regardless of
    // scan outcome. Non-fatal + logged; content-hash keyed so a video's repeated
    // frames and any retry dedup instead of piling up.
    // A sampled video frame is incidental evidence, not a photo the user chose
    // as a catalog exemplar. Keep it out of durable Storage entirely. Deliberate
    // still-image uploads retain the existing private archival path.
    const archived =
      source === 'video_upload'
        ? Promise.resolve(images.map(() => null))
        : Promise.all(
            images.map((f) =>
              archiveScanImage(supabase, {
                orgId: session.organizationId,
                userId: session.userId,
                bytes: Buffer.from(f.image_base64, 'base64'),
                mime: f.mime,
                source,
              }),
            ),
          );

    try {
      const perImage = await readImages(images, session);

      // Flatten (stamping per-frame index + time), then enrich in parallel.
      const flatRaw = perImage.flatMap((items, idx) =>
        items.map((it): VisionItem => ({
          product_name: it.name,
          quantity: it.quantity,
          unit_name: it.unit,
          visible_codes: it.visible_codes ?? [],
          count_confidence: it.quantity === null ? 'low' : (it.count_confidence ?? 'low'),
          ...(it.brand ? { brand: it.brand } : {}),
          ...(it.region_box ? { region_box: it.region_box } : {}),
          image_index: idx + 1,
          frame_time_ms: images[idx]!.frame_time_ms,
        })),
      );
      // Video frames all show the SAME shelf, so summing per-frame rows would
      // multiply the real stock by the frame count — collapse to max-per-product
      // instead. Multi-image uploads stay per-image (different shelves is the
      // common case there).
      const flat = source === 'video_upload' ? dedupeSameShelfItems(flatRaw) : flatRaw;
      if (flat.length > MAX_ITEMS_TOTAL) throw new ShelfParseIncompleteError();
      const enriched: BatchScanItem[] = await Promise.all(
        flat.map(async (it) => {
          const codes = canonicalCodes(it.visible_codes);
          return {
            ...it,
            canonical_codes: codes,
            // Code-first match (UPC/GTIN → catalog), then fuzzy name.
            suggestion: await topCatalogMatch(
              supabase,
              session.organizationId,
              it.product_name,
              codes,
            ),
          };
        }),
      );

      const scans: BatchScan[] = perImage.map((_, idx) => ({
        image_index: idx + 1,
        frame_time_ms: images[idx]!.frame_time_ms,
        items: enriched.filter((e) => e.image_index === idx + 1),
      }));

      return ok({
        items: enriched,
        scans,
        image_count: perImage.length,
        item_count: enriched.length,
        source,
        engine: 'claude' as const,
      });
    } finally {
      // Ensure archival completes within the request; archiveScanImage never throws.
      await archived;
    }
  } catch (err) {
    if (err instanceof ShelfParseIncompleteError)
      return fail(err.message, 502, 'vision_incomplete');
    if (err instanceof ShelfParseEmptyError)
      return fail('A photo could not be read. Retake it.', 502, 'vision_unavailable');
    return fromError(err);
  }
}

/** Stop scheduling on failure and await paid reads already in flight before returning. */
async function readImages(
  images: z.infer<typeof schema>['images'],
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>,
): Promise<ParsedItemRow[][]> {
  const results: ParsedItemRow[][] = new Array<ParsedItemRow[]>(images.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < images.length) {
      const index = next++;
      const image = images[index]!;
      try {
        const result = await parseShelfItems({
          base64: image.image_base64,
          mime: image.mime,
          caller: 'web:batch-scan',
          organizationId: session.organizationId,
          vertical: session.vertical,
        });
        results[index] = result.items;
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(CONCURRENCY, images.length) }, () => worker()),
  );
  const rejected = settled.find((result) => result.status === 'rejected');
  if (rejected?.status === 'rejected') throw rejected.reason;
  return results;
}
