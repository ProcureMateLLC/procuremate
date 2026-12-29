import * as Sentry from '@sentry/nextjs';
import type { SessionContext } from '@/lib/auth/session';
import { audit } from '@/lib/audit/log';
import { deriveUserName } from '@/components/design/format';
import { isRpcUserError } from '@/lib/api/respond';
import { logger } from '@/lib/logger';
import { notifyRequestAnswered } from '@/lib/notifications/write';
import { createServiceRoleClient } from '@/lib/supabase/service';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { z } from 'zod';

type RequestClient = SupabaseClient<Database>;

export interface RequestBatchReceipt {
  requested: number;
  applied: number;
  failed: number;
}

export interface RequestReceiveReceipt {
  requestId: string;
  receivedQuantity: number;
  transferId: string | null;
}

export async function approveRequests(
  client: RequestClient,
  session: SessionContext,
  requestIds: string[],
): Promise<RequestBatchReceipt> {
  let applied = 0;
  const appliedIds: string[] = [];
  const failures: { id: string; message: string }[] = [];
  for (const id of requestIds) {
    const { error } = await client.rpc('approve_request', { p_request: id });
    if (error) failures.push({ id, message: error.message });
    else {
      applied += 1;
      appliedIds.push(id);
    }
  }

  reportUnexpectedBatchFailures(session.organizationId, 'approve_request', failures);

  if (applied > 0) {
    await audit(session, 'request_approved', {
      target_type: 'stock_request',
      target_id: requestIds.join(','),
      metadata: { approved: applied, requested: requestIds.length, failed: failures.length },
    });
    const deciderName = await loadActorName(client, session);
    const service = createServiceRoleClient();
    for (const id of appliedIds) {
      await notifyRequestAnswered(service, {
        requestId: id,
        decision: 'approved',
        deciderName,
      });
    }
  }

  if (applied === 0 && failures[0]) throw new RequestDecisionError(failures[0].message);
  return { applied, requested: requestIds.length, failed: failures.length };
}

export async function denyRequest(
  client: RequestClient,
  session: SessionContext,
  input: {
    requestId: string;
    reason: string;
    /** Extra audit fields (e.g. the buy-instead item + quantity). */
    metadata?: Record<string, unknown>;
  },
): Promise<{ denied: true }> {
  const { error } = await client.rpc('deny_request', {
    p_request: input.requestId,
    p_reason: input.reason,
  });
  if (error) throw new RequestDecisionError(error.message);

  await audit(session, 'request_denied', {
    target_type: 'stock_request',
    target_id: input.requestId,
    metadata: { reason: input.reason, ...input.metadata },
  });
  await notifyRequestAnswered(createServiceRoleClient(), {
    requestId: input.requestId,
    decision: 'denied',
    deciderName: await loadActorName(client, session),
  });
  return { denied: true };
}

/**
 * "Buy instead" is a denial with a fixed reason and the item + quantity on the
 * audit row, so the Buy board can pick the product up; the route and Argus's
 * buy-instead-of-request share this one wording.
 */
export async function buyInsteadOfRequest(
  client: RequestClient,
  session: SessionContext,
  input: { requestId: string; canonicalItemId: string; quantity: number },
): Promise<{ buyInstead: true }> {
  await denyRequest(client, session, {
    requestId: input.requestId,
    reason: 'Buying instead — the hub can’t cover this move',
    metadata: {
      buyInstead: true,
      canonicalItemId: input.canonicalItemId,
      quantity: input.quantity,
    },
  });
  return { buyInstead: true };
}

export async function sendRequests(
  client: RequestClient,
  session: SessionContext,
  requestIds: string[],
): Promise<RequestBatchReceipt> {
  let applied = 0;
  const failures: { id: string; message: string }[] = [];
  for (const id of requestIds) {
    const { error } = await client.rpc('mark_request_sent', { p_request: id });
    if (error) failures.push({ id, message: error.message });
    else applied += 1;
  }

  reportUnexpectedBatchFailures(session.organizationId, 'mark_request_sent', failures);

  if (applied > 0) {
    await audit(session, 'request_sent', {
      target_type: 'stock_request',
      target_id: requestIds.join(','),
      metadata: { sent: applied, requested: requestIds.length, failed: failures.length },
    });
  }

  if (applied === 0 && failures[0]) throw new RequestDecisionError(failures[0].message);
  return { applied, requested: requestIds.length, failed: failures.length };
}

export async function receiveRequest(
  client: RequestClient,
  session: SessionContext,
  input: { requestId: string; receivedQuantity: number },
): Promise<RequestReceiveReceipt> {
  const [viewerResult, requestResult] = await Promise.all([
    client
      .from('users')
      .select('name, email, home_location_id')
      .eq('id', session.userId)
      .eq('organization_id', session.organizationId)
      .maybeSingle(),
    client
      .from('stock_requests')
      .select(
        'id, organization_id, room_id, requested_by, status, canonical_item_id, rooms(location_id)',
      )
      .eq('id', input.requestId)
      .eq('organization_id', session.organizationId)
      .maybeSingle(),
  ]);
  if (viewerResult.error) throw new Error(viewerResult.error.message);
  if (requestResult.error) throw new Error(requestResult.error.message);
  if (!viewerResult.data) throw new RequestDecisionError('forbidden: no organization for caller');
  if (!requestResult.data) throw new RequestDecisionError('not found: request');

  const request = requestResult.data as typeof requestResult.data & {
    rooms: { location_id: string | null } | { location_id: string | null }[] | null;
  };
  const room = Array.isArray(request.rooms) ? request.rooms[0] : request.rooms;
  const homeLocationId = viewerResult.data.home_location_id;
  const canReceive =
    request.requested_by === session.userId ||
    homeLocationId === null ||
    (room?.location_id !== null && room?.location_id === homeLocationId);
  if (!canReceive) throw new RequestDecisionError('forbidden: request is for another building');
  if (request.status !== 'in_transit') {
    throw new RequestDecisionError(`invalid: request is not in transit (${request.status})`);
  }
  if (request.canonical_item_id === null) {
    throw new RequestDecisionError('invalid: a freeform request cannot move tracked stock');
  }

  const submitter =
    viewerResult.data.name ?? deriveUserName(viewerResult.data.email ?? session.email);
  const service = createServiceRoleClient();
  const { data, error } = await service.rpc('receive_request', {
    p_org: session.organizationId,
    p_room_id: request.room_id,
    p_request: request.id,
    p_received_quantity: input.receivedQuantity,
    p_submitter: submitter,
    p_received_by: session.userId,
  });
  if (error) {
    if (isRpcUserError(error.message)) throw new RequestDecisionError(error.message);
    logger.error('requests: receive_request failed', {
      organizationId: session.organizationId,
      requestId: input.requestId,
      error: error.message,
    });
    throw new Error(error.message);
  }

  const receipt = receiveRpcReceiptSchema.parse(data);
  await audit(session, 'request_received', {
    target_type: 'stock_request',
    target_id: input.requestId,
    metadata: {
      receivedQuantity: receipt.received_quantity,
      transferId: receipt.transfer_id,
    },
  });
  return {
    requestId: receipt.id,
    receivedQuantity: receipt.received_quantity,
    transferId: receipt.transfer_id,
  };
}

async function loadActorName(client: RequestClient, session: SessionContext): Promise<string> {
  const { data } = await client
    .from('users')
    .select('name, email')
    .eq('id', session.userId)
    .maybeSingle();
  return data?.name ?? deriveUserName(data?.email ?? session.email);
}

function reportUnexpectedBatchFailures(
  organizationId: string,
  command: 'approve_request' | 'mark_request_sent',
  failures: { id: string; message: string }[],
): void {
  const unexpected = failures.filter((failure) => !isRpcUserError(failure.message));
  if (unexpected.length === 0) return;
  logger.error(`requests: ${command} unexpected failures`, {
    organizationId,
    count: unexpected.length,
    messages: unexpected.map((failure) => failure.message),
  });
  Sentry.captureException(
    new Error(`${command}: ${unexpected.length} unexpected fault(s) in a partial batch`),
  );
}

export class RequestDecisionError extends Error {}

const receiveRpcReceiptSchema = z
  .object({
    id: z.string().uuid(),
    status: z.literal('received'),
    received_quantity: z.number().int().nonnegative(),
    transfer_id: z.string().uuid().nullable(),
  })
  .strict();
