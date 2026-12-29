import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { acceptVisionDetection } from '@/lib/inventory/writes';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';
import { decideReview, ReviewDecisionError } from '@/lib/review/decide';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

// Defense-in-depth: the gated accept_vision_detection RPC accepts arbitrary
// jsonb, but we shape-check at the route boundary so a malformed client body
// fails fast with a 422 rather than surfacing a database-side error.
const detectionSchema = z.object({
  inventory_item_id: z.string().min(1),
  quantity: z.number(),
  confidence: z.number().min(0).max(1),
  user_confirmed: z.boolean().optional(),
});

const schema = z.union([
  z.object({
    detections: z.array(detectionSchema).min(1).max(500),
    status: z.undefined().optional(),
  }),
  z.object({
    detections: z.array(detectionSchema).max(0),
    status: z.literal('rejected'),
  }),
]);

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const { id } = await params;

    const body = schema.parse(await req.json());
    const supabase = await createClient();

    if (body.status === 'rejected') {
      const receipt = await decideReview(supabase, {
        organizationId: session.organizationId,
        userId: session.userId,
        source: 'camera_event',
        id,
        decision: { action: 'reject' },
      });
      scheduleReviewNoticeRefresh(session.organizationId);
      return ok(receipt);
    }

    await acceptVisionDetection(supabase, {
      cameraEventId: id,
      detections: body.detections,
    });
    // Waiting camera photos count toward the review notice too.
    scheduleReviewNoticeRefresh(session.organizationId);
    return ok({ status: 'approved' });
  } catch (err) {
    if (err instanceof ReviewDecisionError) {
      if (err.kind === 'already_reviewed') return fail('Already reviewed', 409, 'already_reviewed');
      if (err.kind === 'forbidden') return fail(err.message, 403, 'forbidden');
      return fromRpcError(err);
    }
    return fromError(err);
  }
}
