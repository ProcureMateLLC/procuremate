import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import {
  acquireSourceLease,
  acceptSourcePage,
  releaseSourceLease,
  type SourceLease,
} from '@/lib/sources/processing';
import { cloverConsentSchema, type CloverConfig } from './connection-contracts';
import { cloverId, CloverReadError, type CloverMapping } from './contracts';
import { getCloverAccess } from './auth';
import { createCloverReader } from './read';
import { cloverSourceLifecycle, checkCloverResult } from './source-store';
import { cloverReadGrants } from './oauth';
import { captureCloverObservation } from './capture';
import { advanceCloverPoll, planCloverPoll } from './poll-plan';
import { cloverItemSchema } from './contracts';

type Client = SupabaseClient<Database>;
const hintSchema = z.object({
  intakeId: z.uuid(),
  objectId: z.string(),
  payload: z.discriminatedUnion('version', [
    z.strictObject({ version: z.literal('clover-order-hint-v1'), id: cloverId }),
    z.strictObject({ version: z.literal('clover-refund-hint-v1'), id: cloverId }),
    z.strictObject({
      version: z.literal('clover-count-hint-v1'),
      id: cloverId,
      catalog: cloverItemSchema,
    }),
  ]),
});
export async function dueCloverSources(client: Client) {
  const { data, error } = await client.rpc('clover_due_work_v1');
  checkCloverResult(error);
  return z.array(z.uuid()).max(10).parse(data);
}
export async function controlCloverSource(
  client: Client,
  id: string,
  action: 'pause' | 'resume' | 'disconnect' | 'retry',
) {
  const { error } = await client.rpc('clover_source_control_v1', {
    p_connection: z.uuid().parse(id),
    p_action: action,
  });
  checkCloverResult(error);
}

/** One durable hint or one bounded list page per invocation. Provider HTTP only
 * is replaceable in tests; Auth, lease, checkpoints and final stock commit are real. */
export async function runCloverSource(
  client: Client,
  id: string,
  config: CloverConfig,
  http: { fetch?: typeof fetch; now?: () => number } = {},
) {
  const lease = await acquireSourceLease(client, id, 'clover');
  if (!lease) return { state: 'busy' as const };
  let claimed: string | undefined,
    polling = false;
  let failure: 'provider_unavailable' | 'invalid_source' | 'needs_reauth' | undefined;
  try {
    const consent = cloverConsentSchema.parse(lease.consent),
      plan = planCloverPoll(lease.checkpoint, consent.historyDays, (http.now ?? Date.now)());
    if (
      lease.status !== 'active' ||
      consent.environment !== config.environment ||
      plan.checkpoint.clientId !== config.clientId
    )
      throw new CloverReadError('scope_mismatch');
    const prefix = `${config.environment}:`;
    if (!lease.accountKey.startsWith(prefix)) throw new CloverReadError('scope_mismatch');
    const binding = {
      organizationId: lease.organizationId,
      connectionId: id,
      provider: 'clover' as const,
      merchantId: cloverId.parse(lease.accountKey.slice(prefix.length)),
      environment: config.environment,
      grants: cloverReadGrants,
    };
    const lifecycle = cloverSourceLifecycle(client, config.clientId, lease);
    const reader = createCloverReader(binding, {
      access: () => getCloverAccess(binding, config.clientId, lifecycle, http),
      fetch: http.fetch,
      maxRequests: 12,
      maxDurationMs: 45000,
    });
    const { data, error } = await client.rpc('source_claim_v1', {
      p_connection: id,
      p_token: lease.token,
    });
    checkCloverResult(error);
    if (data !== null) {
      claimed = z.object({ intakeId: z.uuid() }).parse(data).intakeId;
      const hint = hintSchema.parse(data);
      const kind =
        hint.payload.version === 'clover-order-hint-v1'
          ? 'order'
          : hint.payload.version === 'clover-refund-hint-v1'
            ? 'refund'
            : 'count';
      if (
        hint.objectId !== `clover-${kind}:${hint.payload.id}` ||
        (hint.payload.version === 'clover-count-hint-v1' &&
          hint.payload.catalog.id !== hint.payload.id)
      )
        throw new CloverReadError('scope_mismatch');
      const mappings = async (ids: string[]): Promise<CloverMapping[]> => {
        const result = await client.rpc('clover_mapping_units_v1', {
          p_connection: id,
          p_token: lease.token,
          p_catalog_ids: ids,
        });
        checkCloverResult(result.error);
        return z
          .array(
            z.strictObject({
              merchantId: cloverId,
              itemId: cloverId,
              sourceUnit: z.string().min(1).max(200),
              mapping: z.null(),
              authority: z.null(),
            }),
          )
          .max(500)
          .parse(result.data);
      };
      try {
        const result = await captureCloverObservation(
          client,
          reader,
          hint.intakeId,
          {
            kind,
            id: hint.payload.id,
            ...(hint.payload.version === 'clover-count-hint-v1' && hint.payload.catalog.name
              ? { label: hint.payload.catalog.name }
              : {}),
          },
          mappings,
          { ownAnalytics: true, ownPersonalization: false, crossOrg: false, modelTraining: false },
          lease.token,
        );
        return { state: result.mode };
      } catch (error) {
        if (
          kind !== 'order' ||
          !(error instanceof CloverReadError) ||
          error.code !== 'not_completed'
        )
          throw error;
        const review = await client.rpc('clover_review_hint_v1', {
          p_connection: id,
          p_token: lease.token,
          p_intake: hint.intakeId,
        });
        checkCloverResult(review.error);
        return { state: 'review' as const };
      }
    }
    const start = await client.rpc('clover_poll_v1', {
      p_connection: id,
      p_token: lease.token,
      p_phase: 'begin',
    });
    checkCloverResult(start.error);
    polling = true;
    if (plan.stream === 'catalog') {
      const page = await reader.catalogPage(plan.catalog.offset);
      await acceptSourcePage(
        client,
        lease,
        advanceCloverPoll(plan, page.nextOffset),
        page.items.map((item) => ({
          objectId: `clover-count:${item.id}`,
          revision: `catalog:${plan.catalog.scanAt}`,
          deliveryId: `catalog:${plan.catalog.scanAt}:${item.id}`,
          effectiveAt: null,
          payload: { version: 'clover-count-hint-v1', id: item.id, catalog: item },
        })),
      );
      return { state: 'accepted' as const, accepted: page.items.length };
    }
    const window = plan.window;
    const page =
      plan.stream === 'orders' ? await reader.changedOrders(window) : await reader.refunds(window);
    const ids = 'orderIds' in page ? page.orderIds : page.refundIds;
    const nextOffset = 'orderIds' in page ? (page.next?.offset ?? null) : page.nextOffset;
    const kind = plan.stream === 'orders' ? 'order' : 'refund';
    await acceptSourcePage(
      client,
      lease,
      advanceCloverPoll(plan, nextOffset),
      ids.map((objectId) => ({
        objectId: `clover-${kind}:${objectId}`,
        revision: `${window.fromMs}:${window.throughMs}`,
        deliveryId: `${kind}:${window.fromMs}:${window.throughMs}:${objectId}`,
        effectiveAt: null,
        payload: { version: `clover-${kind}-hint-v1`, id: objectId },
      })),
    );
    return { state: 'accepted' as const, accepted: ids.length };
  } catch (error) {
    failure =
      error instanceof CloverReadError && error.code === 'needs_reauth'
        ? 'needs_reauth'
        : error instanceof z.ZodError
          ? 'invalid_source'
          : 'provider_unavailable';
    if (claimed) {
      const result = await client.rpc('source_fail_v1', {
        p_connection: id,
        p_token: lease.token,
        p_intake: claimed,
        p_code: failure === 'invalid_source' ? 'invalid_source' : 'provider_unavailable',
      });
      // Concurrent disconnect/reauth already fences this worker; never reacquire.
      if (result.error?.code !== '42501') checkCloverResult(result.error);
    }
    throw error;
  } finally {
    await finish(client, lease, polling, failure);
  }
}
async function finish(
  client: Client,
  lease: SourceLease,
  polling: boolean,
  error?: 'provider_unavailable' | 'invalid_source' | 'needs_reauth',
) {
  if (polling) {
    const result = await client.rpc('clover_poll_v1', {
      p_connection: lease.connectionId,
      p_token: lease.token,
      p_phase: 'finish',
      ...(error ? { p_error: error } : {}),
    });
    if (result.error?.code !== '42501') checkCloverResult(result.error);
  } else {
    try {
      await releaseSourceLease(client, lease, error);
    } catch (e) {
      // releaseSourceLease exposes forbidden for a revoked or replaced lease.
      if (!(e instanceof Error) || e.message !== 'forbidden') throw e;
    }
  }
}
