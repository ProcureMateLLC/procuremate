import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { acquireSourceLease, acceptSourcePage, releaseSourceLease } from '@/lib/sources/processing';
import { squareConsentSchema, squareReadScopes, type SquareConfig } from './connection-contracts';
import { squareId, SquareReadError, type SquareMapping } from './contracts';
import { getSquareAccess } from './auth';
import { createSquareReader } from './read';
import { squareSourceLifecycle, checkSquareResult } from './source-store';
import { captureSquareObservation } from './capture';
import { advanceSquarePoll, planSquarePoll } from './poll-plan';

type Client = SupabaseClient<Database>;
export const squareHintSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    version: z.literal('square-hint-v1'),
    kind: z.enum(['order', 'payment', 'refund', 'return']),
    id: squareId,
  }),
  z.strictObject({
    version: z.literal('square-hint-v1'),
    kind: z.literal('count'),
    id: squareId,
    locationId: squareId,
  }),
]);
export function squareHintObject(hint: z.infer<typeof squareHintSchema>) {
  // IDs can approach 192 characters each; hash the count's tuple rather than truncating either identity.
  return hint.kind === 'count'
    ? `square-count:${squareDigest(JSON.stringify([hint.locationId, hint.id]))}`
    : `square-${hint.kind}:${hint.id}`;
}
import { squareDigest } from './oauth';
export async function dueSquareSources(client: Client) {
  const { data, error } = await client.rpc('square_due_work_v1');
  checkSquareResult(error);
  return z.array(z.uuid()).max(10).parse(data);
}
export async function controlSquareSource(
  client: Client,
  id: string,
  action: 'pause' | 'resume' | 'disconnect' | 'retry',
) {
  const { error } = await client.rpc('square_source_control_v1', {
    p_connection: z.uuid().parse(id),
    p_action: action,
  });
  checkSquareResult(error);
}
/** Native worker: one durable hint or bounded page. Only external HTTP is replaceable in integration tests. */
export async function runSquareSource(
  client: Client,
  id: string,
  config: SquareConfig,
  http: { fetch?: typeof fetch; now?: () => number } = {},
) {
  const lease = await acquireSourceLease(client, id, 'square');
  if (!lease) return { state: 'busy' as const };
  let claimed: string | undefined,
    polling = false,
    failure: 'provider_unavailable' | 'invalid_source' | 'needs_reauth' | undefined;
  try {
    const consent = squareConsentSchema.parse(lease.consent),
      plan = planSquarePoll(lease.checkpoint, consent.locationIds, (http.now ?? Date.now)());
    if (
      lease.status !== 'active' ||
      consent.environment !== config.environment ||
      plan.checkpoint.clientId !== config.clientId ||
      !lease.accountKey.startsWith(`${config.environment}:`)
    )
      throw new SquareReadError('scope_mismatch');
    const binding = {
      organizationId: lease.organizationId,
      connectionId: id,
      provider: 'square' as const,
      merchantId: squareId.parse(lease.accountKey.slice(config.environment.length + 1)),
      environment: config.environment,
      locationIds: consent.locationIds,
      scopes: [...squareReadScopes],
    };
    const lifecycle = squareSourceLifecycle(client, config.clientId, lease);
    const reader = createSquareReader(binding, {
      access: () =>
        getSquareAccess(
          binding,
          { id: config.clientId, secret: config.clientSecret },
          lifecycle,
          http,
        ),
      fetch: http.fetch,
      maxRequests: 12,
      maxDurationMs: 45000,
    });
    const { data, error } = await client.rpc('source_claim_v1', {
      p_connection: id,
      p_token: lease.token,
    });
    checkSquareResult(error);
    if (data !== null) {
      claimed = z.object({ intakeId: z.uuid() }).parse(data).intakeId;
      const claim = z
          .object({ intakeId: z.uuid(), objectId: z.string(), payload: squareHintSchema })
          .parse(data),
        hint = claim.payload;
      if (claim.objectId !== squareHintObject(hint)) throw new SquareReadError('scope_mismatch');
      async function review(reason: 'not_completed' | 'count_unknown' | 'unsupported') {
        const r = await client.rpc('square_review_hint_v1', {
          p_connection: id,
          p_token: lease!.token,
          p_intake: claim.intakeId,
          p_reason: reason,
        });
        checkSquareResult(r.error);
        return { state: 'review' as const };
      }
      const mappings = async (ids: string[]): Promise<SquareMapping[]> => {
        const r = await client.rpc('square_mapping_units_v1', {
          p_connection: id,
          p_token: lease.token,
          p_catalog_ids: ids,
        });
        checkSquareResult(r.error);
        return z
          .array(
            z.strictObject({
              merchantId: squareId,
              locationId: squareId,
              variationId: squareId,
              catalogVersion: z.string().nullable(),
              sourceUnit: z.string().min(1).max(200),
              mapping: z.null(),
              authority: z.null(),
            }),
          )
          .max(500)
          .parse(r.data);
      };
      try {
        const notice =
          hint.kind === 'count'
            ? { kind: hint.kind, id: hint.id, locationId: hint.locationId }
            : { kind: hint.kind, id: hint.id };
        const result = await captureSquareObservation(
          client,
          reader,
          claim.intakeId,
          notice,
          mappings,
          { ownAnalytics: true, ownPersonalization: false, crossOrg: false, modelTraining: false },
          lease.token,
        );
        if (result.reason === 'count_unknown') return await review('count_unknown');
        return { state: result.mode };
      } catch (error) {
        if (
          error instanceof SquareReadError &&
          (error.code === 'not_completed' || error.code === 'unsupported')
        )
          return await review(error.code);
        throw error;
      }
    }
    const start = await client.rpc('square_poll_v1', {
      p_connection: id,
      p_token: lease.token,
      p_phase: 'begin',
    });
    checkSquareResult(start.error);
    polling = true;
    const hints: z.infer<typeof squareHintSchema>[] = [];
    let next, revision: string;
    if (plan.stream === 'catalog') {
      const page = await reader.catalogPage(plan.catalog.cursor);
      next = advanceSquarePoll(plan, page.next);
      revision = `catalog:${plan.catalog.scanAt}`;
      for (const item of page.objects)
        if (!item.is_deleted)
          hints.push({
            version: 'square-hint-v1',
            kind: 'count',
            id: item.id,
            locationId: consent.locationIds[plan.catalog.locationIndex]!,
          });
    } else {
      const page =
        plan.stream === 'orders'
          ? await reader.changedOrders(plan.requestWindow, plan.window.cursor)
          : plan.stream === 'refunds'
            ? await reader.refunds(
                plan.requestWindow,
                consent.locationIds[plan.window.locationIndex]!,
                plan.window.cursor,
              )
            : await reader.returns(plan.requestWindow, plan.window.cursor);
      next = advanceSquarePoll(plan, page.next);
      revision = `${plan.window.fromMs}:${plan.window.throughMs}`;
      for (const objectId of 'orderIds' in page ? page.orderIds : page.ids)
        hints.push({
          version: 'square-hint-v1',
          kind:
            plan.stream === 'orders' ? 'order' : plan.stream === 'refunds' ? 'refund' : 'return',
          id: objectId,
        });
    }
    await acceptSourcePage(
      client,
      lease,
      next,
      hints.map((hint) => ({
        objectId: squareHintObject(hint),
        revision,
        deliveryId: `poll:${revision}:${squareHintObject(hint)}`,
        effectiveAt: null,
        payload: hint,
      })),
    );
    return { state: 'accepted' as const, accepted: hints.length };
  } catch (error) {
    failure =
      error instanceof SquareReadError && error.code === 'needs_reauth'
        ? 'needs_reauth'
        : error instanceof z.ZodError
          ? 'invalid_source'
          : 'provider_unavailable';
    if (claimed) {
      const r = await client.rpc('source_fail_v1', {
        p_connection: id,
        p_token: lease.token,
        p_intake: claimed,
        p_code: failure === 'invalid_source' ? 'invalid_source' : 'provider_unavailable',
      });
      if (r.error?.code !== '42501') checkSquareResult(r.error);
    }
    throw error;
  } finally {
    if (polling) {
      const r = await client.rpc('square_poll_v1', {
        p_connection: id,
        p_token: lease.token,
        p_phase: 'finish',
        ...(failure ? { p_error: failure } : {}),
      });
      if (r.error?.code !== '42501') checkSquareResult(r.error);
    } else
      try {
        await releaseSourceLease(client, lease, failure);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'forbidden') throw error;
      }
  }
}
