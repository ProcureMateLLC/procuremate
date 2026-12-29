import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import {
  fail,
  failInternal,
  fromError,
  fromRpcError,
  ok,
  rpcUserSentence,
} from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { logger } from '@/lib/logger';
import {
  CameraMonitoringError,
  ClipConsentRequiredError,
  setCameraMonitoring,
} from '@/lib/cameras/monitoring';
import {
  plainStartingStockRefusal,
  startingStockReceiptSchema,
  startingStockTicketSchema,
  STARTING_STOCK_MAX_COUNT,
  STARTING_STOCK_MAX_LINES,
  STARTING_STOCK_NOTICE_NEEDED,
} from '@/lib/cameras/starting-stock';
import { loadStartingStockPlan, StartingStockRpcError } from '@/lib/cameras/starting-stock-load';

// 500 lines of one id and one number fit with room to spare.
const MAX_BODY_BYTES = 128 * 1024;
const RESUME_FAILED = 'The camera could not start again.';

const lineSchema = z.union([
  z
    .object({
      inventory_item_id: z.string().uuid(),
      counted_quantity: z.number().int().min(0).max(STARTING_STOCK_MAX_COUNT),
    })
    .strict(),
  z.object({ inventory_item_id: z.string().uuid(), keep_recorded: z.literal(true) }).strict(),
]);

const bodySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('start'),
      camera_id: z.string().uuid(),
      discard_waiting: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal('confirm'),
      ticket_id: z.string().uuid(),
      lines: z.array(lineSchema).min(1).max(STARTING_STOCK_MAX_LINES),
      resume: z.boolean(),
      accept_unconfirmed: z.boolean().default(false),
    })
    .strict(),
]);

const querySchema = z.object({ camera_id: z.string().uuid() });

function refusal(message: string | null | undefined) {
  return fromRpcError({ message: plainStartingStockRefusal(message) });
}

/** Who may count: an owner or manager with a session, the same people who can pause a camera. */
async function adminSession() {
  const session = await getSession();
  if (!session) return { response: fail('Unauthorized', 401) };
  if (!canAdminister(session.role)) {
    return { response: fail('Only an admin can set starting stock.', 403) };
  }
  const limited = await checkRateLimit(rateLimiters.standard, session.userId);
  if (limited) return { response: limited };
  return { session };
}

/** What the page shows before and during a count, including the pause status it polls. */
export async function GET(request: Request) {
  try {
    const gate = await adminSession();
    if (!gate.session) return gate.response;
    const { camera_id } = querySchema.parse(
      Object.fromEntries(new URL(request.url).searchParams.entries()),
    );
    const client = await createClient();
    try {
      return ok(await loadStartingStockPlan(client, gate.session.organizationId, camera_id));
    } catch (error) {
      if (error instanceof StartingStockRpcError) return refusal(error.message);
      throw error;
    }
  } catch (error) {
    return fromError(error);
  }
}

/** Human-confirmed counts only. Pictures and model observations stay in Desktop. */
export async function POST(request: Request) {
  try {
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const gate = await adminSession();
    if (!gate.session) return gate.response;
    const session = gate.session;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const body = bodySchema.parse(await readBoundedJson(request, MAX_BODY_BYTES));
    const client = await createClient();

    if (body.action === 'start') {
      const { data, error } = await client.rpc('start_camera_stock_count', {
        p_camera: body.camera_id,
        p_discard_waiting: body.discard_waiting,
      });
      if (error) return refusal(error.message);
      const ticket = startingStockTicketSchema.safeParse(data);
      if (!ticket.success) return failInternal(new Error('starting stock ticket off contract'));
      return ok(ticket.data);
    }

    const { data, error } = await client.rpc('commit_camera_stock_review', {
      p_ticket: body.ticket_id,
      p_lines: body.lines,
      p_accept_unconfirmed: body.accept_unconfirmed,
    });
    if (error) return refusal(error.message);
    const parsed = startingStockReceiptSchema.safeParse(data);
    if (!parsed.success) return failInternal(new Error('starting stock receipt off contract'));
    const receipt = parsed.data;

    // Start the cameras this count paused, in the same request. A replayed
    // receipt does it again: resuming an active camera changes nothing.
    const resumeFailures: { cameraId: string; message: string }[] = [];
    if (body.resume) {
      for (const cameraId of receipt.paused_camera_ids) {
        try {
          await setCameraMonitoring(client, session.organizationId, cameraId, 'active');
        } catch (resumeError) {
          if (resumeError instanceof ClipConsentRequiredError) {
            resumeFailures.push({ cameraId, message: STARTING_STOCK_NOTICE_NEEDED });
          } else if (resumeError instanceof CameraMonitoringError) {
            resumeFailures.push({
              cameraId,
              message: rpcUserSentence(resumeError.message) ?? RESUME_FAILED,
            });
          } else {
            logger.warn('starting stock resume failed', { camera_id: cameraId });
            resumeFailures.push({ cameraId, message: RESUME_FAILED });
          }
        }
      }
    }
    return ok({ receipt, resumeFailures });
  } catch (error) {
    return fromError(error);
  }
}
