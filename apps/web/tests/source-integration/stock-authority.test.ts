import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { expect, it } from 'vitest';
import { authorizeTestClover } from './clover-fixture';
import type { Database } from '@procuremate/shared-types';
import { authorizeTestSquare } from './square-fixture';
import { acquireSourceLease, acceptSourcePage, releaseSourceLease } from '@/lib/sources/processing';
import { captureCloverObservation } from '@/lib/pos/clover/capture';
import { createCloverReader } from '@/lib/pos/clover/read';
import { captureSquareObservation } from '@/lib/pos/square/capture';
import { createSquareReader } from '@/lib/pos/square/read';
import { loadProductRoomRecords } from '@/lib/buy/reorder-board-load';
import { loadItemIntelligenceV1 } from '@/lib/inventory/item-intelligence-load';
import { loadItemReorderBy } from '@/lib/buy-agent/reorder-by-load';
import { loadEligibleConsumption, loadUnitsUsed } from '@/lib/buy-agent/consumption-load';
import { loadUsageEvents, analyzeUsageEvents } from '@/lib/reports/usage-load';
import {
  binding as squareBinding,
  sale as squareSale,
} from '@/lib/pos/square/__fixtures__/fixture';
import {
  binding as fixtureBinding,
  eligibility,
  requestUrl,
  sale,
} from '@/lib/pos/clover/__fixtures__/fixture';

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
  throw new Error('Owned disposable local database required');
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient<Database>(url, key, options);
it('commits concurrent worker retries and source receipts once, with actual Auth/RLS and final stock guards', async () => {
  const email = `stock-${randomUUID()}@example.test`,
    password = `Local-${randomUUID()}!`;
  const user = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (user.error) throw user.error;
  const org = await service
    .from('organizations')
    .insert({ name: 'Owned stock fixture', vertical: 'other' })
    .select('id')
    .single();
  if (org.error) throw org.error;
  const member = await service.from('users').upsert({
    id: user.data.user.id,
    organization_id: org.data.id,
    email,
    name: 'Stock owner',
    role: 'owner',
  });
  if (member.error) throw member.error;
  const sb = createClient<Database>(url!, anon!, options);
  expect((await sb.auth.signInWithPassword({ email, password })).error).toBeNull();
  const product = await service
    .from('canonical_items')
    .insert({
      canonical_name: `Stock bottle ${randomUUID()}`,
      vertical: 'other',
      category: 'other',
    })
    .select('id')
    .single();
  if (product.error) throw product.error;
  const item = await sb.rpc('create_inventory_item', {
    p_canonical_item_id: product.data.id,
    p_display_name: 'Stock bottles',
    p_initial_quantity: 0,
    p_source: 'manual',
  });
  if (item.error || !item.data) throw item.error;
  expect(
    (await sb.rpc('update_inventory_metadata', { p_item: item.data, p_unit: 'bottle' })).error,
  ).toBeNull();
  const merchantId = `LOCAL-${randomUUID()}`;
  const authorized = await authorizeTestClover(sb, service, merchantId);
  const connection = { data: authorized.connectionId };
  expect(
    (
      await sb.rpc('set_pos_product_mapping_v1', {
        p_input: {
          connectionId: connection.data,
          itemId: item.data,
          catalogId: 'BOTTLE',
          variantKey: 'BOTTLE',
          fromUnit: 'bottle',
          numerator: '1',
          denominator: '1',
          evidence: 'Exact 500ml bottle label verified',
        },
      })
    ).error,
  ).toBeNull();
  const command = {
    requestId: randomUUID(),
    connectionId: connection.data,
    itemId: item.data,
    mode: 'movement_derived',
    action: 'activate',
    quantity: '30',
    asOf: '2026-10-20T00:00:00Z',
    watermark: 'local-cutoff',
    evidence: 'Whole pool counted; isolated test only',
  };
  expect((await sb.rpc('control_stock_authority_v1', { p_input: command })).error).toBeNull();
  const lease = await acquireSourceLease(service, connection.data, 'clover');
  if (!lease) throw new Error('Missing local source lease');
  expect(await acquireSourceLease(service, connection.data, 'clover')).toBeNull();
  const snapshot = {
    version: 'pos-shadow-v1',
    objectId: 'SALE25',
    kind: 'sale',
    state: 'active',
    revision: { id: '1', sequence: '1' },
    occurredAt: '2026-10-21T00:00:00Z',
    businessDate: '2026-10-21',
    transformVersion: 'local-fixture-v1',
    amount: null,
    eligibility: {
      ownAnalytics: true,
      ownPersonalization: false,
      crossOrg: false,
      modelTraining: false,
    },
    lines: [
      {
        id: 'LINE',
        catalogItemId: 'BOTTLE',
        variantKey: 'BOTTLE',
        label: 'Bottle',
        quantity: '25',
        unit: 'bottle',
        unsupported: null,
        mapping: null,
        authority: null,
      },
    ],
  };
  const page = await acceptSourcePage(service, lease, { cursor: 'local-page' }, [
    {
      objectId: 'sale:SALE25',
      revision: '1',
      deliveryId: 'local-delivery',
      effectiveAt: snapshot.occurredAt,
      payload: snapshot,
    },
  ]);
  const intake = page.intakeIds[0]!;
  expect(
    (await service.rpc('source_claim_v1', { p_connection: connection.data, p_token: lease.token }))
      .error,
  ).toBeNull();
  expect(
    (
      await service.rpc('commit_pos_source_v1', {
        p_connection: connection.data,
        p_token: randomUUID(),
        p_intake: intake,
      })
    ).error?.code,
  ).toBe('42501');
  const replies = await Promise.all(
    Array.from({ length: 8 }, () =>
      service.rpc('commit_pos_source_v1', {
        p_connection: connection.data!,
        p_token: lease.token,
        p_intake: intake,
      }),
    ),
  );
  for (const reply of replies) expect(reply.error).toBeNull();
  expect(new Set(replies.map((r) => JSON.stringify(r.data))).size).toBe(1);
  const stock = async () => {
    const r = await sb
      .from('inventory_items')
      .select('quantity_on_hand')
      .eq('id', item.data!)
      .single();
    if (r.error) throw r.error;
    return r.data.quantity_on_hand;
  };
  expect(await stock()).toBe(5);
  expect(
    (
      await sb.rpc('apply_inventory_change_v2', {
        p_item: item.data,
        p_delta: -25,
        p_source: 'camera',
        p_resolution_proof: { kind: 'user_confirmed' },
      })
    ).error?.code,
  ).toBe('23505');
  expect(await stock()).toBe(5);
  const removal = {
    requestId: randomUUID(),
    connectionId: connection.data,
    itemId: item.data,
    mode: 'movement_derived',
    action: 'non_sale',
    quantity: '2',
    asOf: '2026-10-22T00:00:00Z',
    kind: 'waste',
    independentRemoval: true,
    evidence: 'Operator witnessed two separate broken bottles',
  };
  const losses = await Promise.all(
    Array.from({ length: 6 }, () => sb.rpc('control_stock_authority_v1', { p_input: removal })),
  );
  for (const loss of losses) expect(loss.error).toBeNull();
  expect(await stock()).toBe(3);
  const ledger = await sb
    .from('inventory_changes')
    .select('quantity_delta,source_effective_at')
    .eq('inventory_item_id', item.data);
  expect(ledger.error).toBeNull();
  expect(ledger.data?.map((r) => r.quantity_delta).sort((a, b) => a - b)).toEqual([-25, -2, 30]);
  expect((await service.rpc('control_stock_authority_v1', { p_input: command })).error?.code).toBe(
    '42501',
  );
  expect(
    (
      await sb.rpc('commit_pos_source_v1', {
        p_connection: connection.data,
        p_token: lease.token,
        p_intake: intake,
      })
    ).error?.code,
  ).toBe('42501');
  // Only Clover HTTP is doubled. Its actual reader, normalizer, durable parent /
  // child revisions and SQL transaction all run against the real local backend.
  const hint = await acceptSourcePage(
    service,
    { ...lease, checkpointVersion: page.checkpointVersion },
    { cursor: 'hint' },
    [
      {
        objectId: 'provider-hint:ORDER1',
        revision: '1',
        deliveryId: 'local-clover-hint',
        effectiveAt: null,
        payload: { kind: 'order', id: 'ORDER1' },
      },
    ],
  );
  expect(
    (await service.rpc('source_claim_v1', { p_connection: connection.data, p_token: lease.token }))
      .error,
  ).toBeNull();
  const fixture = sale();
  fixture.order.merchant = { id: merchantId };
  fixture.order.createdTime = Date.parse('2026-10-23T00:00:00Z').toString();
  fixture.order.modifiedTime = Date.parse('2026-10-23T00:00:01Z').toString();
  fixture.lines[0]!.item = { id: 'BOTTLE' };
  fixture.lines[0]!.quantitySold = '1';
  fixture.lines[0]!.unitName = 'bottle';
  const binding = {
    ...fixtureBinding,
    merchantId,
    organizationId: org.data.id,
    connectionId: connection.data,
  };
  const reader = createCloverReader(binding, {
    access: () => Promise.resolve({ ...binding, accessToken: 'synthetic', status: 'active' }),
    fetch: async (input) => {
      const target = new URL(requestUrl(input));
      if (!target.pathname.includes(`/${merchantId}/orders/ORDER1`))
        throw new Error('Unexpected provider fixture URL');
      return Response.json(
        target.pathname.endsWith('/line_items') ? { elements: fixture.lines } : fixture.order,
      );
    },
  });
  const captured = await captureCloverObservation(
    service,
    reader,
    hint.intakeIds[0]!,
    { kind: 'order', id: 'ORDER1' },
    [],
    eligibility,
    lease.token,
  );
  expect(captured.mode).toBe('live');
  expect(await stock()).toBe(2);
  expect(
    await captureCloverObservation(
      service,
      reader,
      hint.intakeIds[0]!,
      { kind: 'order', id: 'ORDER1' },
      [],
      eligibility,
      lease.token,
    ),
  ).toEqual(captured);
  expect(await stock()).toBe(2);
  const raceSnapshot = {
    ...snapshot,
    objectId: 'LATE-RACE',
    occurredAt: '2026-10-24T00:00:00Z',
    lines: snapshot.lines.map((line) => ({ ...line, quantity: '1' })),
  };
  const racePage = await acceptSourcePage(
    service,
    { ...lease, checkpointVersion: hint.checkpointVersion },
    { cursor: 'count-race' },
    [
      {
        objectId: 'sale:LATE-RACE',
        revision: '1',
        deliveryId: 'late-race-delivery',
        effectiveAt: raceSnapshot.occurredAt,
        payload: raceSnapshot,
      },
    ],
  );
  expect(
    (await service.rpc('source_claim_v1', { p_connection: connection.data, p_token: lease.token }))
      .error,
  ).toBeNull();
  const raced = await Promise.all([
    service.rpc('commit_pos_source_v1', {
      p_connection: connection.data,
      p_token: lease.token,
      p_intake: racePage.intakeIds[0]!,
    }),
    sb.rpc('control_stock_authority_v1', {
      p_input: {
        ...command,
        requestId: randomUUID(),
        action: 'recount',
        quantity: '2',
        asOf: '2026-10-25T00:00:00Z',
        watermark: 'count-covers-late-sale',
      },
    }),
  ]);
  for (const reply of raced) expect(reply.error).toBeNull();
  expect(await stock()).toBe(2);
  await releaseSourceLease(service, lease);
  // Real C09/P11 readers consume the just-committed count, authority and health.
  // No test double for auth, SQL, inventory, source state or these readers.
  const readerInput = {
    itemId: item.data,
    category: null,
    now: new Date(),
    records: await loadProductRoomRecords(sb, org.data.id),
    extras: new Map(),
  };
  const intelligence = await loadItemIntelligenceV1(sb, org.data.id, readerInput);
  expect(intelligence?.stock).toMatchObject({ onHand: 2, authorityStatus: 'available' });
  expect(intelligence?.stock.authority?.items[0]?.connection_id).toBe(connection.data);
  expect(intelligence?.stock.lastVerified?.at).toBe('2026-10-25T00:00:00+00:00');
  expect(intelligence?.provenance.sourceSync).not.toBeNull();
  expect(intelligence?.provenance.effectiveThrough).toBeNull();
  expect(intelligence?.reorder).toMatchObject({ orderBy: null, orderReady: false });
  expect(
    (
      await sb.rpc('control_stock_authority_v1', {
        p_input: {
          ...command,
          requestId: randomUUID(),
          action: 'pause',
        },
      })
    ).error,
  ).toBeNull();
  const paused = await loadItemIntelligenceV1(sb, org.data.id, readerInput);
  expect(paused?.stock).toMatchObject({ onHand: null, authorityStatus: 'partial' });
  expect(paused?.reorder).toMatchObject({
    nextAction: 'verify_count',
    orderBy: null,
    orderReady: false,
  });
  expect(
    (await loadItemReorderBy(sb, org.data.id, readerInput))?.evidence.stockNeedsVerification,
  ).toBe(true);
  // A backfill arriving after a recount must inform usage on its original date,
  // without changing today's stock. Out-of-order revisions replace that fact.
  const historyLease = await acquireSourceLease(service, connection.data, 'clover');
  if (!historyLease) throw new Error('Missing history lease');
  let checkpointVersion = historyLease.checkpointVersion;
  for (const [revision, quantity] of [
    ['1', '9'],
    ['3', '12'],
    ['2', '10'],
  ]) {
    const historical = {
      ...snapshot,
      objectId: 'OLD',
      revision: { id: revision!, sequence: revision! },
      occurredAt: '2026-09-01T00:00:00Z',
      businessDate: '2026-09-01',
      lines: snapshot.lines.map((line) => ({ ...line, quantity: quantity! })),
    };
    const historyPage = await acceptSourcePage(
      service,
      { ...historyLease, checkpointVersion },
      { cursor: `history-${revision}` },
      [
        {
          objectId: 'sale:OLD',
          revision: revision!,
          deliveryId: `old-${revision}`,
          effectiveAt: historical.occurredAt,
          payload: historical,
        },
      ],
    );
    checkpointVersion = historyPage.checkpointVersion;
    expect(
      (
        await service.rpc('source_claim_v1', {
          p_connection: connection.data,
          p_token: historyLease.token,
        })
      ).error,
    ).toBeNull();
    expect(
      (
        await service.rpc('commit_pos_source_v1', {
          p_connection: connection.data,
          p_token: historyLease.token,
          p_intake: historyPage.intakeIds[0]!,
        })
      ).error,
    ).toBeNull();
  }
  await releaseSourceLease(service, historyLease);
  expect(await stock()).toBe(2);
  const period = { since: '2026-09-01T00:00:00Z', until: '2026-10-28T00:00:00Z' };
  const usage = await loadEligibleConsumption(sb, org.data.id, period);
  expect(
    usage
      .get(item.data)
      ?.filter((e) => e.createdAt.toISOString().startsWith('2026-09-01'))
      .map((e) => e.quantityDelta),
  ).toEqual([-12]);
  expect((await loadUnitsUsed(sb, org.data.id, period)).get(item.data)).toBe(41);
  expect(
    (await loadUnitsUsed(sb, org.data.id, { ...period, since: '2026-10-01T00:00:00Z' })).get(
      item.data,
    ),
  ).toBe(29);
  const report = await loadUsageEvents(sb, org.data.id, period.since, period.until);
  expect(report.reduce((sum, event) => sum + event.units, 0)).toBe(41);
  expect(analyzeUsageEvents(report, new Date(period.since), new Date(period.until)).status).toBe(
    'unknown',
  );
  const historyInput = { ...readerInput, now: new Date('2026-10-28T00:00:00Z') };
  expect((await loadItemIntelligenceV1(sb, org.data.id, historyInput))?.usage).toMatchObject({
    observedUnits: 41,
    unitsPerDay: null,
    status: 'unknown',
  });
  expect((await loadItemReorderBy(sb, org.data.id, historyInput))?.evidence.usage).toMatchObject({
    observedUnits: 41,
    unitsPerDay: null,
    status: 'unknown',
  });
  expect(
    (await sb.rpc('source_control_v1', { p_connection: connection.data, p_action: 'pause' })).error,
  ).toBeNull();
  await sb.auth.signOut();
});

it('Square order and payment hints converge through real intake and SQL while shadow stays non-mutating', async () => {
  const email = `square-${randomUUID()}@example.test`,
    password = `Local-${randomUUID()}!`;
  const user = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (user.error) throw user.error;
  const org = await service
    .from('organizations')
    .insert({ name: 'Owned Square fixture', vertical: 'other' })
    .select('id')
    .single();
  if (org.error) throw org.error;
  expect(
    (
      await service.from('users').upsert({
        id: user.data.user.id,
        organization_id: org.data.id,
        email,
        name: 'Square owner',
        role: 'owner',
      })
    ).error,
  ).toBeNull();
  const sb = createClient<Database>(url!, anon!, options);
  expect((await sb.auth.signInWithPassword({ email, password })).error).toBeNull();
  const product = await service
    .from('canonical_items')
    .insert({
      canonical_name: `Square cable ${randomUUID()}`,
      vertical: 'other',
      category: 'other',
    })
    .select('id')
    .single();
  if (product.error) throw product.error;
  const item = await sb.rpc('create_inventory_item', {
    p_canonical_item_id: product.data.id,
    p_display_name: 'Square cable',
    p_initial_quantity: 30,
    p_source: 'manual',
  });
  if (item.error || !item.data) throw item.error;
  expect(
    (await sb.rpc('update_inventory_metadata', { p_item: item.data, p_unit: 'cable' })).error,
  ).toBeNull();
  const connection = {
    data: (await authorizeTestSquare(sb, service, `M-${randomUUID()}`)).connectionId,
  };
  expect(
    (
      await sb.rpc('set_pos_product_mapping_v1', {
        p_input: {
          connectionId: connection.data,
          itemId: item.data,
          catalogId: 'CABLE1M',
          variantKey: '["LOCATION1","CABLE1M","1770000000000"]',
          fromUnit: 'item',
          numerator: '12',
          denominator: '1',
          evidence: 'Verified 1 metre black cable, twelve per box',
        },
      })
    ).error,
  ).toBeNull();
  const lease = await acquireSourceLease(service, connection.data, 'square');
  if (!lease) throw new Error('Missing Square source lease');
  const page = await acceptSourcePage(service, lease, { cursor: 'square-page' }, [
    {
      objectId: 'provider-hint:ORDER1',
      revision: '1',
      deliveryId: 'local-square-order',
      effectiveAt: null,
      payload: { kind: 'order', id: 'ORDER1' },
    },
    {
      objectId: 'provider-hint:PAY1',
      revision: '1',
      deliveryId: 'local-square-payment',
      effectiveAt: null,
      payload: { kind: 'payment', id: 'PAY1' },
    },
  ]);
  expect(
    (await service.rpc('source_claim_v1', { p_connection: connection.data, p_token: lease.token }))
      .error,
  ).toBeNull();
  const binding = { ...squareBinding, organizationId: org.data.id, connectionId: connection.data };
  const reader = createSquareReader(binding, {
    access: () => Promise.resolve({ ...binding, accessToken: 'synthetic', status: 'active' }),
    fetch: async (input) => {
      const target = new URL(requestUrl(input));
      if (target.pathname === '/v2/payments/PAY1')
        return Response.json({
          payment: { id: 'PAY1', location_id: 'LOCATION1', order_id: 'ORDER1' },
        });
      if (target.pathname === '/v2/orders/ORDER1') return Response.json({ order: squareSale() });
      throw new Error('Unexpected Square fixture URL');
    },
  });
  const first = await captureSquareObservation(
    service,
    reader,
    page.intakeIds[0]!,
    { kind: 'order', id: 'ORDER1' },
    [],
    eligibility,
    lease.token,
  );
  expect(
    (await service.rpc('source_claim_v1', { p_connection: connection.data, p_token: lease.token }))
      .error,
  ).toBeNull();
  const second = await captureSquareObservation(
    service,
    reader,
    page.intakeIds[1]!,
    { kind: 'payment', id: 'PAY1' },
    [],
    eligibility,
    lease.token,
  );
  expect(first.mode).toBe('shadow');
  expect(second).toEqual(first);
  expect(
    (await sb.from('inventory_items').select('quantity_on_hand').eq('id', item.data).single()).data
      ?.quantity_on_hand,
  ).toBe(30);
  const observations = await service
    .from('pos_shadow_observations')
    .select('id')
    .eq('connection_id', connection.data);
  expect(observations.error).toBeNull();
  expect(observations.data).toHaveLength(1);
  await releaseSourceLease(service, lease);
  expect(
    (await sb.rpc('source_control_v1', { p_connection: connection.data, p_action: 'pause' })).error,
  ).toBeNull();
  await sb.auth.signOut();
});
