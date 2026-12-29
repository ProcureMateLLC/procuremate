import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { expect, it, vi } from 'vitest';
import type { Database } from '@procuremate/shared-types';
import { authorizeTestClover, cloverTestConfig } from './clover-fixture';
import {
  runCloverSource,
  controlCloverSource,
  dueCloverSources,
} from '@/lib/pos/clover/sync-store';
import { cloverSourceLifecycle, loadCloverConnections } from '@/lib/pos/clover/source-store';
import { getCloverAccess } from '@/lib/pos/clover/auth';
import { loadPosShadowReview } from '@/lib/pos/shadow-load';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import { cloverReadGrants } from '@/lib/pos/clover/oauth';

const url = process.env.SOURCE_TEST_URL,
  anon = process.env.SOURCE_TEST_ANON_KEY,
  key = process.env.SOURCE_TEST_SERVICE_KEY;
if (
  !url ||
  !anon ||
  !key ||
  process.env.SOURCE_TEST_OWNED !== 'true' ||
  new URL(url).protocol !== 'http:' ||
  !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)
)
  throw Error('Owned disposable local Auth/database required');
const options = { auth: { persistSession: false, autoRefreshToken: false } },
  service = createClient<Database>(url, key, options);
async function operator() {
  const email = `clover-${randomUUID()}@example.test`,
    password = `Local-only-${randomUUID()}!`;
  const user = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (user.error || !user.data.user) throw Error('Local Auth user failed');
  const org = await service
    .from('organizations')
    .insert({ name: 'Clover isolated fixture', vertical: 'other' })
    .select('id')
    .single();
  if (org.error) throw org.error;
  const member = await service.from('users').upsert({
    id: user.data.user.id,
    organization_id: org.data.id,
    email,
    name: 'Clover owner',
    role: 'owner',
  });
  if (member.error) throw member.error;
  const sb = createClient<Database>(url!, anon!, options);
  expect((await sb.auth.signInWithPassword({ email, password })).error).toBeNull();
  return { sb, organizationId: org.data.id, userId: user.data.user.id };
}
it('runs native OAuth, durable polling/capture, exact mapping, history and shadow through real Auth/SQL', async () => {
  const a = await operator(),
    merchantId = `M-${randomUUID()}`;
  const { connectionId } = await authorizeTestClover(a.sb, service, merchantId);
  const product = await service
    .from('canonical_items')
    .insert({
      canonical_name: `Clover bottle ${randomUUID()}`,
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
          variantKey: 'BOTTLE',
          fromUnit: 'bottle',
          numerator: '1',
          denominator: '1',
          evidence: 'Verified bottle count; no pack inference',
        },
      })
    ).error,
  ).toBeNull();
  let quantity = 25,
    revision = Date.now() - 29.5 * 86400000;
  const occurred = revision - 1000;
  const http = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(String(input));
    expect(u.origin).toBe('https://apisandbox.dev.clover.com');
    expect(init?.method).toBe('GET');
    if (
      u.pathname === `/v3/merchants/${merchantId}/refunds` ||
      u.pathname === `/v3/merchants/${merchantId}/items`
    )
      return Response.json({ elements: [] });
    if (u.pathname === `/v3/merchants/${merchantId}/orders`)
      return Response.json({ elements: [{ id: 'ORDER1' }] });
    if (u.pathname.endsWith('/orders/ORDER1/line_items'))
      return Response.json({
        elements: [
          {
            id: 'LINE1',
            item: { id: 'BOTTLE' },
            name: 'Bottle',
            quantitySold: quantity,
            modifications: [],
          },
        ],
      });
    if (u.pathname.endsWith('/orders/ORDER1'))
      return Response.json({
        id: 'ORDER1',
        merchant: { id: merchantId },
        paymentState: 'PAID',
        createdTime: occurred,
        modifiedTime: revision,
        currency: 'USD',
        total: 2500,
      });
    throw Error('Unexpected provider request');
  });
  expect(await dueCloverSources(service)).toContain(connectionId);
  expect(await runCloverSource(service, connectionId, cloverTestConfig, { fetch: http })).toEqual({
    state: 'accepted',
    accepted: 1,
  });
  expect(await runCloverSource(service, connectionId, cloverTestConfig, { fetch: http })).toEqual({
    state: 'shadow',
  });
  let review = await loadPosShadowReview(a.sb, a.organizationId);
  expect(review.demand.map((x) => x.quantityDelta)).toEqual(['25']);
  expect(review.stockEffects).toBe(0);
  expect(
    (await a.sb.from('inventory_items').select('quantity_on_hand').eq('id', itemId).single()).data
      ?.quantity_on_hand,
  ).toBe(30);
  // Another poll delivery of the same authoritative revision has no second economic/stock effect.
  const nextOrder = async () => {
    // Refund list, catalog list, next order page, then the retained order claim.
    for (let step = 0; step < 4; step++) {
      await controlCloverSource(a.sb, connectionId, 'retry');
      await runCloverSource(service, connectionId, cloverTestConfig, { fetch: http });
    }
  };
  await nextOrder();
  expect((await loadPosShadowReview(a.sb, a.organizationId)).revisions).toHaveLength(1);
  quantity = 27;
  revision += 1000;
  await nextOrder();
  review = await loadPosShadowReview(a.sb, a.organizationId);
  expect(review.demand.map((x) => x.quantityDelta)).toEqual(['25', '2']);
  const history = await loadEligibleConsumption(a.sb, a.organizationId, {
    since: new Date(occurred - 1000).toISOString(),
  });
  expect(history.get(itemId)?.map((x) => x.quantityDelta)).toEqual([-27]);
  expect(
    (await a.sb.from('inventory_items').select('quantity_on_hand').eq('id', itemId).single()).data
      ?.quantity_on_hand,
  ).toBe(30);
  const b = await operator();
  expect(await loadCloverConnections(b.sb)).toEqual([]);
  await expect(controlCloverSource(b.sb, connectionId, 'disconnect')).rejects.toThrow('forbidden');
  await controlCloverSource(a.sb, connectionId, 'pause');
  const before = http.mock.calls.length;
  await expect(
    runCloverSource(service, connectionId, cloverTestConfig, { fetch: http }),
  ).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(before);
  await controlCloverSource(a.sb, connectionId, 'resume');
  await controlCloverSource(a.sb, connectionId, 'disconnect');
  expect((await loadCloverConnections(a.sb))[0]?.status).toBe('revocation_pending');
  expect(await dueCloverSources(service)).not.toContain(connectionId);
});
it('captures catalog/count and financial refund evidence through the actual queue without stock or supplier spend', async () => {
  const a = await operator(),
    merchant = `M-${randomUUID()}`;
  const { connectionId } = await authorizeTestClover(a.sb, service, merchant);
  const time = Date.now() - 1000;
  const http = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(String(input));
    expect(u.origin).toBe('https://apisandbox.dev.clover.com');
    expect(init?.method).toBe('GET');
    const path = u.pathname.replace(`/v3/merchants/${merchant}`, '');
    if (path === '/orders') return Response.json({ elements: [] });
    if (path === '/refunds') return Response.json({ elements: [{ id: 'REF1' }] });
    if (path === '/refunds/REF1')
      return Response.json({
        id: 'REF1',
        orderRef: { id: 'ORDER1' },
        amount: 123,
        createdTime: time,
      });
    if (path === '/orders/ORDER1')
      return Response.json({
        id: 'ORDER1',
        paymentState: 'PAID',
        currency: 'USD',
        modifiedTime: time,
      });
    if (path === '/orders/ORDER1/line_items') return Response.json({ elements: [] });
    if (path === '/items')
      return Response.json({
        elements: [{ id: 'UNMAPPED', name: 'Unknown pack', unitName: '', modifiedTime: time }],
      });
    if (path === '/item_stocks/UNMAPPED')
      return Response.json({ item: { id: 'UNMAPPED' }, quantity: 12, modifiedTime: time });
    throw Error('Unexpected external double path');
  });
  // Orders page, refund page/claim, catalog page/count claim. A fresh invocation
  // loads the committed cursor every time; no in-memory source implementation.
  for (let cycle = 0; cycle < 2; cycle++) {
    for (let step = 0; step < 5; step++) {
      await controlCloverSource(a.sb, connectionId, 'retry');
      await runCloverSource(service, connectionId, cloverTestConfig, { fetch: http });
    }
  }
  const rows = await a.sb
    .from('pos_shadow_observations')
    .select('snapshot')
    .eq('connection_id', connectionId);
  expect(rows.error).toBeNull();
  expect(rows.data).toHaveLength(2);
  expect(rows.data).toEqual(
    expect.arrayContaining([
      {
        snapshot: expect.objectContaining({
          kind: 'financial_refund',
          amount: { amountMinor: '123', currency: 'USD', exponent: 2 },
          lines: [],
        }),
      },
      {
        snapshot: expect.objectContaining({
          kind: 'maintained_count',
          lines: [
            expect.objectContaining({
              label: 'Unknown pack',
              quantity: '12',
              unit: null,
              mapping: null,
            }),
          ],
        }),
      },
    ]),
  );
  const review = await loadPosShadowReview(a.sb, a.organizationId);
  expect(review.demand).toHaveLength(0);
  expect(review.stockEffects).toBe(0);
  expect(review.revisions.find((r) => r.kind === 'maintained_count')?.lines[0]?.status).toBe(
    'mapping_required',
  );
  expect(
    (await a.sb.from('inventory_changes').select('id').eq('organization_id', a.organizationId))
      .data,
  ).toEqual([]);
  expect(
    (await a.sb.from('spend_events').select('id').eq('organization_id', a.organizationId)).data,
  ).toEqual([]);
  expect((await loadCloverConnections(a.sb))[0]).toMatchObject({ pending: 0, failed: 0 });
});
it('serializes real database token rotation and fences a crash before dispatch', async () => {
  const a = await operator(),
    merchantId = `M-${randomUUID()}`;
  const { connectionId } = await authorizeTestClover(a.sb, service, merchantId, Date.now() + 30000);
  const binding = {
    organizationId: a.organizationId,
    connectionId,
    provider: 'clover' as const,
    merchantId,
    environment: 'sandbox' as const,
    grants: cloverReadGrants,
  };
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider = vi.fn<typeof fetch>(async () => {
    await barrier;
    return Response.json({
      access_token: 'rotated-access',
      refresh_token: 'rotated-refresh',
      access_token_expiration: Math.floor(Date.now() / 1000) + 3600,
      refresh_token_expiration: Math.floor(Date.now() / 1000) + 86400,
    });
  });
  const first = getCloverAccess(
    binding,
    cloverTestConfig.clientId,
    cloverSourceLifecycle(service, cloverTestConfig.clientId),
    { fetch: provider },
  );
  await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1));
  await expect(
    getCloverAccess(
      binding,
      cloverTestConfig.clientId,
      cloverSourceLifecycle(service, cloverTestConfig.clientId),
      { fetch: provider },
    ),
  ).rejects.toThrow();
  release();
  expect((await first).accessToken).toBe('rotated-access');
  expect(
    (
      await getCloverAccess(
        binding,
        cloverTestConfig.clientId,
        cloverSourceLifecycle(service, cloverTestConfig.clientId),
        { fetch: provider },
      )
    ).accessToken,
  ).toBe('rotated-access');
  expect(provider).toHaveBeenCalledTimes(1);
  const crashed = cloverSourceLifecycle(service, cloverTestConfig.clientId);
  await expect(
    crashed.exclusive(binding, async () => {
      const c = await crashed.load(binding);
      await crashed.beginRotation(binding, c.refreshToken);
      throw Error('simulated process crash after durable fence');
    }),
  ).rejects.toThrow('simulated process crash');
  await expect(
    getCloverAccess(
      binding,
      cloverTestConfig.clientId,
      cloverSourceLifecycle(service, cloverTestConfig.clientId),
      { fetch: provider },
    ),
  ).rejects.toThrow('needs_reauth');
  expect(provider).toHaveBeenCalledTimes(1);
});
it('does not save a rotated token after an actual concurrent pause', async () => {
  const a = await operator(),
    merchantId = `M-${randomUUID()}`;
  const { connectionId } = await authorizeTestClover(a.sb, service, merchantId, Date.now() + 30000);
  const binding = {
    organizationId: a.organizationId,
    connectionId,
    provider: 'clover' as const,
    merchantId,
    environment: 'sandbox' as const,
    grants: cloverReadGrants,
  };
  const provider = vi.fn<typeof fetch>(async () => {
    await controlCloverSource(a.sb, connectionId, 'pause');
    return Response.json({
      access_token: 'unsaved-access',
      refresh_token: 'consumed-refresh',
      access_token_expiration: Math.floor(Date.now() / 1000) + 3600,
      refresh_token_expiration: Math.floor(Date.now() / 1000) + 86400,
    });
  });
  await expect(
    getCloverAccess(
      binding,
      cloverTestConfig.clientId,
      cloverSourceLifecycle(service, cloverTestConfig.clientId),
      { fetch: provider },
    ),
  ).rejects.toThrow();
  expect((await loadCloverConnections(a.sb))[0]?.status).toBe('paused');
  await controlCloverSource(a.sb, connectionId, 'resume');
  await expect(
    getCloverAccess(
      binding,
      cloverTestConfig.clientId,
      cloverSourceLifecycle(service, cloverTestConfig.clientId),
      { fetch: provider },
    ),
  ).rejects.toThrow('needs_reauth');
  expect(provider).toHaveBeenCalledTimes(1);
});
