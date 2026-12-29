import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { expect, it, vi } from 'vitest';
import type { Database } from '@procuremate/shared-types';
import { authorizeTestSquare, squareTestConfig } from './square-fixture';
import { runSquareSource, controlSquareSource } from '@/lib/pos/square/sync-store';
import {
  squareSourceLifecycle,
  loadSquareConnections,
  revokeSquareSource,
} from '@/lib/pos/square/source-store';
import { acceptSquareEvent } from '@/lib/pos/square/events';
import { getSquareAccess } from '@/lib/pos/square/auth';
import { squareReadScopes } from '@/lib/pos/square/connection-contracts';
import { loadPosShadowReview } from '@/lib/pos/shadow-load';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import { beginSquareAuthorization } from '@/lib/pos/square/oauth';
import { squareAuthorizationStore } from '@/lib/pos/square/source-store';
import { squareTestConsent } from './square-fixture';
import { beginCloverAuthorization } from '@/lib/pos/clover/oauth';
import { cloverAuthorizationStore } from '@/lib/pos/clover/source-store';
import { cloverTestConfig, cloverTestConsent } from './clover-fixture';

const url = process.env.SOURCE_TEST_URL,
  anon = process.env.SOURCE_TEST_ANON_KEY,
  key = process.env.SOURCE_TEST_SERVICE_KEY;
if (
  !url ||
  !anon ||
  !key ||
  process.env.SOURCE_TEST_OWNED !== 'true' ||
  new URL(url).protocol !== 'http:' ||
  !['localhost', '127.0.0.1'].includes(new URL(url).hostname)
)
  throw Error('Owned local Auth/database required');
const options = { auth: { persistSession: false, autoRefreshToken: false } },
  service = createClient<Database>(url, key, options);
async function operator() {
  const email = `square-${randomUUID()}@example.test`,
    password = `Local-only-${randomUUID()}!`;
  const u = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (u.error) throw u.error;
  const org = await service
    .from('organizations')
    .insert({ name: 'Square isolated fixture', vertical: 'other' })
    .select('id')
    .single();
  if (org.error) throw org.error;
  const member = await service.from('users').upsert({
    id: u.data.user.id,
    organization_id: org.data.id,
    email,
    name: 'Square owner',
    role: 'owner',
  });
  if (member.error) throw member.error;
  const sb = createClient<Database>(url!, anon!, options);
  expect((await sb.auth.signInWithPassword({ email, password })).error).toBeNull();
  return { sb, organizationId: org.data.id };
}
const bindingFor = (organizationId: string, connectionId: string, merchantId: string) => ({
  organizationId,
  connectionId,
  merchantId,
  provider: 'square' as const,
  environment: 'sandbox' as const,
  locationIds: ['LOCATION1'],
  scopes: [...squareReadScopes],
});
it('bounds concurrent native authorization attempts across both POS providers', async () => {
  const a = await operator();
  const attempts = await Promise.allSettled(
    Array.from({ length: 10 }, (_, index) =>
      index % 2 === 0
        ? beginSquareAuthorization(
            squareTestConfig,
            squareTestConsent,
            squareAuthorizationStore(a.sb, service),
          )
        : beginCloverAuthorization(
            cloverTestConfig,
            cloverTestConsent,
            cloverAuthorizationStore(a.sb, service),
          ),
    ),
  );
  expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
  for (const failure of attempts.filter((r) => r.status === 'rejected'))
    expect(failure.reason).toMatchObject({ code: 'conflict' });
});
it('uses real OAuth, retained polling/events, protected mappings, revision totals and unchanged shadow stock', async () => {
  const a = await operator(),
    merchantId = `M-${randomUUID()}`,
    { connectionId } = await authorizeTestSquare(a.sb, service, merchantId);
  const product = await service
    .from('canonical_items')
    .insert({
      canonical_name: `Square bottles ${randomUUID()}`,
      vertical: 'other',
      category: 'other',
    })
    .select('id')
    .single();
  if (product.error) throw product.error;
  const created = await a.sb.rpc('create_inventory_item', {
    p_canonical_item_id: product.data.id,
    p_display_name: 'Bottles',
    p_initial_quantity: 30,
    p_source: 'manual',
  });
  if (created.error || !created.data) throw created.error;
  const itemId = created.data;
  expect(
    (await a.sb.rpc('update_inventory_metadata', { p_item: itemId, p_unit: 'bottle' })).error,
  ).toBeNull();
  expect(
    (
      await a.sb.rpc('set_pos_product_mapping_v1', {
        p_input: {
          connectionId,
          itemId,
          catalogId: 'BOTTLE',
          variantKey: '["LOCATION1","BOTTLE","1"]',
          fromUnit: 'item',
          numerator: '1',
          denominator: '1',
          evidence: 'Exact single bottle verified',
        },
      })
    ).error,
  ).toBeNull();
  const time = Date.now() - 86400000;
  let version = 1,
    quantity = '25';
  const http = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(String(input));
    expect(u.origin).toBe('https://connect.squareupsandbox.com');
    expect(new Headers(init?.headers).get('Square-Version')).toBe('2026-09-16');
    if (u.pathname === '/v2/orders/search')
      return Response.json({ order_entries: [{ order_id: 'ORDER1', location_id: 'LOCATION1' }] });
    if (u.pathname === '/v2/orders/ORDER1')
      return Response.json({
        order: {
          id: 'ORDER1',
          location_id: 'LOCATION1',
          state: 'COMPLETED',
          version,
          closed_at: new Date(time).toISOString(),
          updated_at: new Date(time + version * 1000).toISOString(),
          line_items: [
            {
              uid: 'LINE',
              catalog_object_id: 'BOTTLE',
              catalog_version: 1,
              quantity,
              name: 'Square bottle',
            },
          ],
        },
      });
    if (u.pathname === '/v2/payments/PAYMENT1')
      return Response.json({
        payment: { id: 'PAYMENT1', location_id: 'LOCATION1', order_id: 'ORDER1' },
      });
    if (u.pathname === '/v2/refunds')
      return Response.json({
        refunds: [
          {
            id: 'REFUND1',
            location_id: 'LOCATION1',
            status: 'COMPLETED',
            amount_money: { amount: 50, currency: 'USD' },
            created_at: new Date(time).toISOString(),
          },
        ],
      });
    if (u.pathname === '/v2/refunds/REFUND1')
      return Response.json({
        refund: {
          id: 'REFUND1',
          location_id: 'LOCATION1',
          status: 'COMPLETED',
          amount_money: { amount: 50, currency: 'USD' },
          created_at: new Date(time).toISOString(),
        },
      });
    if (u.pathname === '/v2/catalog/list')
      return Response.json({
        objects: [
          {
            id: 'UNKNOWN',
            type: 'ITEM_VARIATION',
            version: 1,
            item_variation_data: { name: 'Unknown pack' },
          },
        ],
      });
    if (u.pathname === '/v2/inventory/UNKNOWN') return Response.json({ counts: [] });
    if (u.pathname === '/v2/inventory/changes/batch-retrieve')
      return Response.json({
        changes: [
          {
            type: 'ADJUSTMENT',
            adjustment: {
              id: 'RETURN1',
              location_id: 'LOCATION1',
              catalog_object_id: 'BOTTLE',
              catalog_object_type: 'ITEM_VARIATION',
              from_state: 'SOLD',
              to_state: 'IN_STOCK',
              quantity: '1',
              occurred_at: new Date(time).toISOString(),
              created_at: new Date(time).toISOString(),
            },
          },
        ],
      });
    if (u.pathname === '/v2/inventory/adjustments/RETURN1')
      return Response.json({
        adjustment: {
          id: 'RETURN1',
          location_id: 'LOCATION1',
          catalog_object_id: 'BOTTLE',
          catalog_object_type: 'ITEM_VARIATION',
          from_state: 'SOLD',
          to_state: 'IN_STOCK',
          quantity: '1',
          occurred_at: new Date(time).toISOString(),
          created_at: new Date(time).toISOString(),
        },
      });
    throw Error('Unexpected external provider request');
  });
  const run = () => runSquareSource(service, connectionId, squareTestConfig, { fetch: http });
  for (let n = 0; n < 8; n++) {
    await controlSquareSource(a.sb, connectionId, 'retry');
    await run();
  }
  let review = await loadPosShadowReview(a.sb, a.organizationId);
  expect(review.demand.map((x) => x.quantityDelta)).toEqual(['25']);
  expect(review.stockEffects).toBe(0);
  const event = (id: string, kind = 'order', objectId = 'ORDER1') => ({
    merchant_id: merchantId,
    event_id: id,
    type: `${kind}.updated`,
    created_at: new Date().toISOString(),
    data: {
      id: objectId,
      type: kind === 'order' ? 'order_updated' : 'payment',
      object:
        kind === 'order'
          ? { order_updated: { order_id: objectId, location_id: 'LOCATION1' } }
          : { payment: { id: objectId, location_id: 'LOCATION1' } },
    },
  });
  const delivery = event('EVENT1');
  expect(await acceptSquareEvent(service, squareTestConfig, delivery)).toMatchObject({
    state: 'accepted',
    accepted: 1,
  });
  expect(await acceptSquareEvent(service, squareTestConfig, delivery)).toMatchObject({
    state: 'accepted',
    accepted: 1,
  });
  await run();
  await acceptSquareEvent(service, squareTestConfig, event('EVENT2', 'payment', 'PAYMENT1'));
  await run();
  expect((await loadPosShadowReview(a.sb, a.organizationId)).demand).toHaveLength(1);
  version = 2;
  quantity = '27';
  await acceptSquareEvent(service, squareTestConfig, event('EVENT3'));
  await run();
  review = await loadPosShadowReview(a.sb, a.organizationId);
  expect(review.demand.map((x) => x.quantityDelta)).toEqual(['25', '2']);
  expect(
    (
      await loadEligibleConsumption(a.sb, a.organizationId, {
        since: new Date(time - 1000).toISOString(),
      })
    )
      .get(itemId)
      ?.map((x) => x.quantityDelta),
  ).toEqual([-27]);
  expect(
    (await a.sb.from('inventory_items').select('quantity_on_hand').eq('id', itemId).single()).data
      ?.quantity_on_hand,
  ).toBe(30);
  // Financial refund and unsequenced physical return also require review; the
  // absent count is retained as count_unknown rather than fabricated zero.
  expect((await loadSquareConnections(a.sb))[0]).toMatchObject({ review: 3 });
  const snapshots = await a.sb
    .from('pos_shadow_observations')
    .select('snapshot')
    .eq('connection_id', connectionId);
  expect(snapshots.error).toBeNull();
  expect(snapshots.data?.map((r) => (r.snapshot as { kind: string }).kind)).toEqual(
    expect.arrayContaining(['financial_refund', 'physical_return']),
  );
  const b = await operator();
  expect(await loadSquareConnections(b.sb)).toEqual([]);
  await expect(controlSquareSource(b.sb, connectionId, 'disconnect')).rejects.toThrow('forbidden');
  await controlSquareSource(a.sb, connectionId, 'pause');
  const calls = http.mock.calls.length;
  await expect(run()).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(calls);
  await controlSquareSource(a.sb, connectionId, 'resume');
  await controlSquareSource(a.sb, connectionId, 'disconnect');
  const revoke = vi.fn<typeof fetch>(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe('/oauth2/revoke');
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      `Client ${squareTestConfig.clientSecret}`,
    );
    expect(JSON.parse(String(init?.body))).toMatchObject({
      client_id: squareTestConfig.clientId,
      revoke_only_access_token: false,
    });
    return Response.json({ success: true });
  });
  expect(
    await revokeSquareSource(service, connectionId, squareTestConfig, { fetch: revoke }),
  ).toEqual({ state: 'disconnected' });
  expect((await loadSquareConnections(a.sb))[0]?.status).toBe('disconnected');
  await expect(run()).rejects.toThrow();
});
it('serializes refresh, recovers a reusable-token lost response, and fences pause before CAS', async () => {
  const a = await operator(),
    merchantId = `M-${randomUUID()}`,
    { connectionId } = await authorizeTestSquare(a.sb, service, merchantId, Date.now() + 30000);
  const binding = bindingFor(a.organizationId, connectionId, merchantId),
    client = { id: squareTestConfig.clientId, secret: squareTestConfig.clientSecret };
  const response = () =>
    Response.json({
      access_token: 'new-access',
      refresh_token: 'synthetic-refresh',
      token_type: 'bearer',
      merchant_id: merchantId,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    });
  const lost = vi.fn<typeof fetch>(async () => {
    throw Error('simulated lost refresh response');
  });
  await expect(
    getSquareAccess(binding, client, squareSourceLifecycle(service, client.id), { fetch: lost }),
  ).rejects.toThrow('unavailable');
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const http = vi.fn<typeof fetch>(async () => {
    await barrier;
    return response();
  });
  const first = getSquareAccess(binding, client, squareSourceLifecycle(service, client.id), {
    fetch: http,
  });
  await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
  await expect(
    getSquareAccess(binding, client, squareSourceLifecycle(service, client.id), { fetch: http }),
  ).rejects.toThrow();
  release();
  expect((await first).accessToken).toBe('new-access');
  expect(
    (
      await getSquareAccess(binding, client, squareSourceLifecycle(service, client.id), {
        fetch: http,
      })
    ).accessToken,
  ).toBe('new-access');
  expect(http).toHaveBeenCalledOnce();
  const pause = vi.fn<typeof fetch>(async () => {
    await controlSquareSource(a.sb, connectionId, 'pause');
    return response();
  });
  await expect(
    getSquareAccess(binding, client, squareSourceLifecycle(service, client.id), {
      fetch: pause,
      now: () => Date.now() + 7200000,
    }),
  ).rejects.toThrow();
  expect((await loadSquareConnections(a.sb))[0]?.status).toBe('paused');
});
it('quarantines failed revocation and a verified revocation fences active capture without a caller-selected tenant', async () => {
  const a = await operator(),
    merchantId = `M-${randomUUID()}`,
    { connectionId } = await authorizeTestSquare(a.sb, service, merchantId);
  await controlSquareSource(a.sb, connectionId, 'disconnect');
  await expect(
    revokeSquareSource(service, connectionId, squareTestConfig, {
      fetch: async () => Response.json({ success: false }),
    }),
  ).rejects.toThrow();
  expect((await loadSquareConnections(a.sb))[0]).toMatchObject({
    status: 'revocation_pending',
    error: 'revocation_failed',
  });
  await expect(authorizeTestSquare(a.sb, service, merchantId)).rejects.toThrow('conflict');
  expect(
    await revokeSquareSource(service, connectionId, squareTestConfig, {
      fetch: async () => Response.json({ success: true }),
    }),
  ).toEqual({ state: 'disconnected' });
  const next = await authorizeTestSquare(a.sb, service, merchantId);
  const event = {
    merchant_id: merchantId,
    event_id: 'REVOKE1',
    type: 'oauth.authorization.revoked',
    created_at: new Date().toISOString(),
    data: {
      id: 'REV1',
      type: 'revocation',
      object: { revocation: { revoked_at: new Date(Date.now() + 1).toISOString() } },
    },
  };
  expect(await acceptSquareEvent(service, squareTestConfig, event)).toEqual({ state: 'revoked' });
  expect((await loadSquareConnections(a.sb))[0]?.status).toBe('needs_reauth');
  await expect(
    runSquareSource(service, next.connectionId, squareTestConfig, {
      fetch: async () => {
        throw Error('must not contact provider');
      },
    }),
  ).rejects.toThrow();
});
