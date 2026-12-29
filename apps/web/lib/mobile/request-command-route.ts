import type { NextRequest } from 'next/server';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { getIdempotent, idempotencyKey, putIdempotent } from '@/lib/api/idempotency';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { logger } from '@/lib/logger';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { RequestDecisionError } from '@/lib/requests/commands';
import { isRequestReplay, type RequestCommand, type RequestStatus } from '@/lib/requests/replay';
import { failDecisionRpc } from '@/lib/requests/decision-error';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

type RequestClient = SupabaseClient<Database>;

/**
 * How a command reports itself when the work had already been done. `receipt`
 * builds the same shape `execute` would have returned, from the state the row is
 * now in.
 */
export interface RequestReplay<TReceipt> {
  command: RequestCommand;
  receipt: (input: {
    requestId: string;
    status: RequestStatus;
    /** What was recorded as received, for commands whose receipt reports it. */
    receivedQuantity: number | null;
  }) => TReceipt;
}

export async function runMobileRequestCommand<TBody, TReceipt>(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
  options: Readonly<{
    bodySchema: z.ZodType<TBody>;
    execute: (input: {
      body: TBody;
      client: RequestClient;
      requestId: string;
      session: NonNullable<Awaited<ReturnType<typeof getSession>>>;
    }) => Promise<TReceipt>;
    /**
     * Which command this is, and what its receipt looks like when the work had
     * already been done. Supplying both turns a refusal on an already-advanced
     * request into the success it actually is, instead of telling someone their
     * completed action failed. Omit them and the refusal surfaces unchanged.
     */
    replay?: RequestReplay<TReceipt>;
  }>,
): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!MOBILE_SERVER_CAPABILITIES.request_actions) {
      return fail('Request actions are not enabled', 403, 'capability_disabled');
    }

    // Requests move stock (send/receive), so a billing-locked workspace is
    // refused here like every other mobile stock write — this was the one
    // stock-moving mobile domain the documented chain's billing step skipped.
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    // Declared out here so the catch can re-read the request's state to tell a
    // replay apart from a genuine conflict.
    let client: RequestClient | null = null;
    let requestId: string | null = null;

    try {
      requestId = z
        .string()
        .uuid()
        .parse((await context.params).id);
      const body = options.bodySchema.parse(await request.json());
      const clientRequestId = idempotencyKey(request);
      const replayKey =
        clientRequestId === null
          ? null
          : `request-command:${new URL(request.url).pathname}:${clientRequestId}`;
      if (replayKey !== null) {
        try {
          const replay = await getIdempotent<TReceipt>(session.organizationId, replayKey);
          if (replay !== null) return ok(replay);
        } catch (error) {
          logger.warn('mobile request command replay cache unavailable', { error });
        }
      }
      client = await createClient();
      const receipt = await options.execute({ body, client, requestId, session });
      if (replayKey !== null) {
        try {
          await putIdempotent(session.organizationId, replayKey, receipt);
        } catch (error) {
          logger.warn('mobile request command replay cache unavailable', { error });
        }
      }
      return ok(receipt);
    } catch (error) {
      if (error instanceof RequestDecisionError) {
        const replayed = await replayReceipt(options.replay, client, session, requestId);
        return replayed === null ? failDecisionRpc(error.message) : ok(replayed);
      }
      return fromError(error);
    }
  } catch (error) {
    return fromError(error);
  }
}

/**
 * The receipt for a command whose effect is already in place, or null when the
 * refusal was genuine.
 *
 * Reads the row's CURRENT state rather than parsing it out of the error string:
 * the message is human copy that may be reworded, and a replay decision must not
 * hinge on its exact wording.
 */
async function replayReceipt<TReceipt>(
  replay: RequestReplay<TReceipt> | undefined,
  client: RequestClient | null,
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>,
  requestId: string | null,
): Promise<TReceipt | null> {
  if (replay === undefined || client === null || requestId === null) return null;

  const { data, error } = await client
    .from('stock_requests')
    .select('status, received_quantity')
    .eq('id', requestId)
    .eq('organization_id', session.organizationId)
    .maybeSingle();
  if (error || !data) return null;

  const { status } = data;
  if (!isRequestReplay(replay.command, status)) return null;
  return replay.receipt({ requestId, status, receivedQuantity: data.received_quantity });
}
