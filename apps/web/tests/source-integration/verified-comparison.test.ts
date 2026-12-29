import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Database, UserRole } from '@procuremate/shared-types';
import { loadCreditStateStrict } from '@/lib/ai-credit/balance-load';
import { planReorderBy } from '@/lib/buy-agent/reorder-by';
import { resetEnvCache } from '@/lib/env';
import { loadVerifiedComparison } from '@/lib/sourcing/verified-comparison-load';
import type { ZincOffersResponse } from '@/lib/ordering/providers/zinc/catalog';
import { loadVerifiedOffers } from '@/lib/sourcing/verified-offer-load';
import {
  confirmedListingFrom,
  confirmedConversion,
  deliveredRequestFor,
} from '@/lib/sourcing/verified-comparison';
import { loadPriceAnalysis } from '@/lib/pricing/price-analysis-load';
import { loadItemFindings } from '@/lib/pricing/findings';
import type { Json } from '@procuremate/shared-types';
import { completeInvoiceSource } from '@/tests/fixtures/invoice-documents';
import { normalizeInvoiceDocument } from '@/lib/invoices/invoice-document';
import { reconcileInvoice } from '@/lib/claude/invoice-reconcile';
import { loadPurchaseReview } from '@/lib/invoices/purchase-review-load';
import {
  reviewContextSchema,
  reviewDraftSchema,
  type ReviewRequest,
} from '@/lib/invoices/purchase-review';
import { buildReviewPosting } from '@/lib/invoices/purchase-review-posting';
import { financialTargetsSchema } from '@/lib/invoices/purchase-review-financial';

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
  throw new Error('Owned local Supabase required; no hosted fallback');

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const service = createClient<Database>(url, key, options);
const actualFetch = globalThis.fetch;
const calls: string[] = [];
let response: ZincOffersResponse;
let responseStatus = 200;
let organizationId: string, foreignOrgId: string, buildingId: string, productId: string;
let identifierId: string;
interface Member {
  sb: ReturnType<typeof createClient<Database>>;
  viewer: { userId: string; role: UserRole };
}
let owner: Member, staff: Member, outsider: Member;
const DAY = 86_400_000;

async function confirmHistoryDocument(itemId: string, paymentFor?: string) {
  const id = randomUUID(),
    source = completeInvoiceSource();
  source.invoice_date = new Date().toISOString().slice(0, 10);
  source.invoice_number = id;
  source.document_type = paymentFor ? 'statement' : 'invoice';
  source.amounts = { subtotal: '25.00', gross: '25.00', paid_amount: null, balance_due: null };
  source.lines = [
    {
      ...source.lines[0]!,
      quantity: paymentFor ? null : '10',
      unit_price: paymentFor ? null : '2.50',
      amount: '25.00',
    },
  ];
  const normalized = normalizeInvoiceDocument(source);
  const document = { ...normalized, trust: reconcileInvoice(normalized) };
  const sourcePath = `org/${organizationId}/price-history-${id}.pdf`;
  const bytes = Buffer.from(`%PDF-synthetic-price-history-${id}`);
  expect(
    (
      await owner.sb.storage
        .from('invoices')
        .upload(sourcePath, bytes, { contentType: 'application/pdf' })
    ).error,
  ).toBeNull();
  expect(
    (
      await owner.sb.rpc('write_invoice_capture_v1', {
        p_input: z.json().parse({
          action: 'create',
          id,
          requestId: randomUUID(),
          revision: 0,
          sourcePath,
          sourceHash: createHash('sha256').update(bytes).digest('hex'),
          document,
        }),
      })
    ).error,
  ).toBeNull();
  const loaded = await loadPurchaseReview(owner.sb, { id });
  if (!loaded.ok) throw Error('Actual purchase history review unavailable');
  const context = reviewContextSchema.parse(loaded.data);
  const input: Extract<ReviewRequest, { action: 'confirm' }> = {
    action: 'confirm',
    id,
    requestId: randomUUID(),
    revision: context.draft.revision,
    document: context.draft.document,
    checkedSource: true,
    paymentEvidenceChecked: !!paymentFor,
    distinctPurchase: false,
    linkClaimId: null,
    choices: [
      {
        lineId: '1',
        inventoryItemId: paymentFor ? null : itemId,
        numerator: paymentFor ? '' : '1',
        denominator: paymentFor ? '' : '1',
        financialEventId: paymentFor ?? null,
      },
    ],
  };
  const targets = paymentFor
    ? await owner.sb.rpc('load_purchase_review_targets_v1', { p_review: id, p_ids: [paymentFor] })
    : null;
  expect(targets?.error ?? null).toBeNull();
  const { distinctPurchase: _distinct, ...review } = input;
  const saved = await owner.sb.rpc('write_invoice_capture_v1', {
    p_input: z.json().parse({
      ...review,
      sourceHash: context.draft.sourceHash,
      confirmation: buildReviewPosting(
        context,
        input,
        targets ? financialTargetsSchema.parse(targets.data).targets : [],
      ),
    }),
  });
  expect(saved.error).toBeNull();
  return z
    .object({ purchase: z.object({ events: z.array(z.object({ eventId: z.uuid() })) }) })
    .parse(reviewDraftSchema.parse(saved.data).result).purchase.events[0]!.eventId;
}

async function createMember(orgId: string, role: UserRole): Promise<Member> {
  const email = `comparison-${randomUUID()}@example.test`,
    password = `Local-${randomUUID()}!`;
  const user = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (user.error) throw user.error;
  const member = await service.from('users').upsert({
    id: user.data.user.id,
    organization_id: orgId,
    email,
    name: 'Comparison fixture',
    role,
  });
  if (member.error) throw member.error;
  const sb = createClient<Database>(url!, anon!, options);
  const login = await sb.auth.signInWithPassword({ email, password });
  if (login.error) throw login.error;
  const persisted = await sb.from('users').select('id,role').eq('id', user.data.user.id).single();
  if (persisted.error) throw persisted.error;
  return { sb, viewer: { userId: persisted.data.id, role: persisted.data.role } };
}

beforeEach(async () => {
  // Only the external HTTP boundary is doubled. No RLS, gate, producer,
  // conversion, comparison or metering implementation is replaced.
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.origin === 'https://api.zinc.com') {
      expect(init?.method).toBe('GET');
      expect(target.pathname).toBe('/products/B000TEST01/offers');
      expect(target.search).toBe('?retailer=amazon');
      calls.push(target.pathname);
      return Response.json(response, { status: responseStatus });
    }
    if (
      target.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost'].includes(target.hostname) ||
      target.port !== new URL(url).port
    )
      throw new Error('External network forbidden in comparison integration test');
    return actualFetch(input, init);
  });
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url);
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', key);
  vi.stubEnv('ZINC_API_KEY', 'fixture-only-not-a-provider-credential');
  vi.stubEnv('ZINC_PRODUCT_COST_PER_CALL_MICROS', '10000');
  resetEnvCache();
  // Every case owns fresh tenants: exhausting credit never affects another test.
  const orgs = await service
    .from('organizations')
    .insert([
      { name: 'Verified comparison local fixture', vertical: 'other' },
      { name: 'Foreign comparison local fixture', vertical: 'other' },
    ])
    .select('id');
  if (orgs.error) throw orgs.error;
  organizationId = orgs.data[0]!.id;
  foreignOrgId = orgs.data[1]!.id;
  owner = await createMember(organizationId, 'owner');
  staff = await createMember(organizationId, 'staff');
  outsider = await createMember(foreignOrgId, 'owner');
  const building = await owner.sb.rpc('create_building', { p_name: 'Comparison destination' });
  if (building.error) throw building.error;
  buildingId = building.data;
  const vendor = await service
    .from('vendors')
    .insert({ organization_id: organizationId, name: 'Amazon' })
    .select('id')
    .single();
  if (vendor.error) throw vendor.error;
  const selected = await owner.sb.rpc('select_inventory_listing_v1', {
    p_input: {
      version: 'selected-listing-v1',
      title: 'Blue cable, 2m, 12 pack',
      brand: 'Fixture',
      productUrl: 'https://www.amazon.com/dp/B000TEST01',
      imageUrl: null,
      packSize: 12,
      unit: 'each',
      packPrice: 10,
      shipping: null,
      targetItemId: null,
      confirmExisting: false,
      vendorId: vendor.data.id,
    },
  });
  if (selected.error) throw selected.error;
  const identity = await owner.sb
    .from('item_identifiers')
    .select('id,canonical_item_id')
    .eq('organization_id', organizationId)
    .not('selected_listing', 'is', null)
    .single();
  if (identity.error) throw identity.error;
  identifierId = identity.data.id;
  productId = identity.data.canonical_item_id;
  expect((await loadCreditStateStrict(service, organizationId)).availableMicros).toBeGreaterThan(0);
});

beforeEach(() => {
  calls.length = 0;
  responseStatus = 200;
  // Synthetic v2 Product Offers response; no retailer or wallet is contacted.
  // https://www.zinc.com/docs/v2/api-reference/products/get-product-offers
  response = {
    status: 'completed',
    timestamp: Math.floor(Date.now() / 1000),
    offers: [
      {
        offer_id: 'cheap-sticker',
        seller: { id: 'one' },
        price: 800,
        condition: 'new',
        available: true,
        shipping_options: [{ price: 1500, delivery_days: { min: 1, max: 2 } }],
      },
      {
        offer_id: 'lower-item-plus-shipping',
        seller: { id: 'two' },
        price: 1000,
        condition: 'new',
        available: true,
        shipping_options: [{ price: 400, delivery_days: { min: 1, max: 2 } }],
      },
    ],
  };
});

afterEach(async () => {
  try {
    for (const member of [owner, staff, outsider])
      if (member) await member.sb.auth.signOut({ scope: 'local' });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetEnvCache();
  }
});

function input(member = owner, shortfallUnits: number | null = 13) {
  const now = new Date();
  const from = new Date(now.getTime() - 60 * DAY).toISOString();
  const through = now.toISOString();
  // P11's real engine consumes an explicitly synthetic usage series here;
  // this is not acceptance of a merchant's stock snapshot or source coverage.
  const plan = planReorderBy({
    buildingId,
    buildingName: 'Comparison destination',
    productKey: productId,
    productName: 'Blue cable, 2m',
    consumption: Array.from({ length: 30 }, (_, n) => ({
      quantityDelta: -4,
      createdAt: new Date(now.getTime() - (n + 1) * DAY),
      usage: {
        seriesKey: 'fixture-series',
        precision: 'instant' as const,
        subtype: 'internal_consumption' as const,
        window: { start: from, end: through },
        coverage: {
          version: 'consumption-coverage-v1',
          sourceKey: 'fixture-series',
          evidenceId: 'fixture-coverage',
          ownAnalytics: true,
          verifiedFrom: from,
          verifiedThrough: through,
          interruptions: [],
        },
      },
    })),
    onHand: 20,
    asOf: through,
    stockReady: true,
    incoming: [],
    lead: { scorecard: null, vendorLeadDays: 5, category: null },
    shortfallUnits,
    hasTarget: true,
    packSize: 1,
  });
  expect(plan.status).toBe('dated');
  return { productId, buildingId, asOf: through, plan, viewer: member.viewer };
}

it('retains actual producer output once, protects it against direct writes, and reads real stored analysis without provider calls', async () => {
  const room = await owner.sb.rpc('create_room', {
    p_name: 'Price room',
    p_location_id: buildingId,
  });
  expect(room.error).toBeNull();
  const item = await owner.sb
    .from('inventory_items')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('canonical_item_id', productId)
    .single();
  expect(item.error).toBeNull();
  // Fixture placement and quote writes both use the actual protected application writers.
  expect(
    (
      await owner.sb.rpc('update_inventory_metadata', {
        p_item: item.data!.id,
        p_room_id: room.data!,
        p_reorder_point: 30,
      })
    ).error,
  ).toBeNull();
  const identity = await owner.sb
    .from('item_identifiers')
    .select('id,selected_listing')
    .eq('id', identifierId)
    .single();
  expect(identity.error).toBeNull();
  const listing = confirmedListingFrom(identity.data!)!;
  const quote = { retailer: 'amazon' as const, productId: 'B000TEST01', url: listing.productUrl };
  const answer = await loadVerifiedOffers(
    {
      organizationId,
      productId,
      destinationId: buildingId,
      listing: quote,
      conversion: confirmedConversion(listing),
    },
    { apiKey: 'fixture-only' },
    { orgId: organizationId },
  );
  expect(answer.outcome.state).toBe('ok');
  const scope = input();
  const request = deliveredRequestFor({
    organizationId,
    productId,
    buildingId,
    asOf: scope.asOf,
    plan: scope.plan,
    listing,
    quote,
  })!;
  const command = {
    p_org: organizationId,
    p_actor: owner.viewer.userId,
    p_item: item.data!.id,
    p_identifier: identifierId,
    p_offer: answer.offers[0] as unknown as Json,
    p_request: request as unknown as Json,
  };
  expect((await owner.sb.rpc('engine_record_price_comparison_v1', command)).error?.code).toBe(
    '42501',
  );
  expect(
    (
      await service.rpc('engine_record_price_comparison_v1', {
        ...command,
        p_actor: staff.viewer.userId,
      })
    ).error?.code,
  ).toBe('42501');
  expect(
    (
      await service.rpc('engine_record_price_comparison_v1', {
        ...command,
        p_actor: outsider.viewer.userId,
      })
    ).error?.code,
  ).toBe('42501');
  const repeated = await Promise.all(
    Array.from({ length: 4 }, () => service.rpc('engine_record_price_comparison_v1', command)),
  );
  for (const result of repeated) expect(result.error).toBeNull();
  expect(new Set(repeated.map((r) => r.data)).size).toBe(1);
  const retained = await owner.sb
    .from('vendor_prices')
    .select('id,comparison_evidence,created_at,quoted_at')
    .eq('id', repeated[0]!.data!)
    .single();
  expect(retained.error).toBeNull();
  expect(Date.parse(retained.data!.created_at)).toBeGreaterThanOrEqual(
    Date.parse(retained.data!.quoted_at),
  );
  expect(
    (
      await owner.sb
        .from('vendor_prices')
        .update({ comparison_evidence: {} })
        .eq('id', retained.data!.id)
    ).error?.code,
  ).toBe('42501');
  expect(
    (await owner.sb.from('vendor_prices').delete().eq('id', retained.data!.id)).error?.code,
  ).toBe('42501');
  const foreign = await outsider.sb.from('vendor_prices').select('id').eq('id', retained.data!.id);
  expect(foreign.error).toBeNull();
  expect(foreign.data).toEqual([]);
  const conflict = structuredClone(command);
  conflict.p_offer = { ...answer.offers[0], availability: 'unavailable' };
  expect((await service.rpc('engine_record_price_comparison_v1', conflict)).error?.code).toBe(
    '23505',
  );
  calls.length = 0;
  // Legacy scalar readers cannot represent C15's unknown tax/shipping and terms.
  // The original full record must survive, without entering their landed-cost math.
  const oldHistory = await owner.sb.rpc('price_history_for_item', {
    p_org: organizationId,
    p_item: item.data!.id,
    p_since: '2020-01-01T00:00:00Z',
  });
  expect(oldHistory.error).toBeNull();
  expect(oldHistory.data).toEqual([]);
  expect((await loadItemFindings(owner.sb, organizationId, item.data!.id)).history).toEqual([]);
  const read = await loadPriceAnalysis(owner.sb, organizationId, {
    itemId: item.data!.id,
    now: new Date(),
    viewer: owner.viewer,
    requiredUnits: '13',
  });
  expect(read?.analysis?.comparisons[0]?.result?.rows[0]).toMatchObject({
    packs: '2',
    suppliedUnits: '24',
    excessUnits: '11',
    eligible: false,
  });
  expect(read?.analysis?.series[0]?.evaluation.state).toBe('insufficient_evidence');
  expect(read?.analysis?.customerAdvice).toBe('disabled');
  expect(read?.analysis?.financialAccess).toBe('restricted');
  expect(
    (
      await service.rpc('sync_billing_entitlements', {
        p_organization_id: organizationId,
        p_plan: 'pro',
        p_extra_cameras: 0,
      })
    ).error,
  ).toBeNull();
  const purchaseId = await confirmHistoryDocument(item.data!.id);
  const unpaid = await loadPriceAnalysis(owner.sb, organizationId, {
    itemId: item.data!.id,
    now: new Date(),
    viewer: owner.viewer,
  });
  expect(unpaid?.analysis?.purchaseHistory).toEqual([
    expect.objectContaining({
      id: purchaseId,
      amountMinor: '2500',
      payment: 'unknown',
      supportedPaymentMinor: null,
    }),
  ]);
  const paymentId = await confirmHistoryDocument(item.data!.id, purchaseId);
  const paid = await loadPriceAnalysis(owner.sb, organizationId, {
    itemId: item.data!.id,
    now: new Date(),
    viewer: owner.viewer,
  });
  expect(paid?.analysis?.purchaseHistory).toEqual([
    expect.objectContaining({
      id: purchaseId,
      amountMinor: '2500',
      payment: 'supported',
      supportedPaymentMinor: '2500',
      paymentEvidenceIds: [paymentId],
      comparisonState: 'insufficient_evidence',
    }),
  ]);
  expect(paid?.analysis?.series).toHaveLength(1); // Paid facts never masquerade as observed quotes.
  expect(calls).toEqual([]);
  expect(
    await loadPriceAnalysis(outsider.sb, foreignOrgId, {
      itemId: item.data!.id,
      now: new Date(),
      viewer: outsider.viewer,
    }),
  ).toBeNull();
  expect(
    (
      await owner.sb
        .from('inventory_items')
        .select('quantity_on_hand')
        .eq('id', item.data!.id)
        .single()
    ).data?.quantity_on_hand,
  ).toBe(0);
});

it('uses the protected 12-pack identity and real producer without promoting incomplete costs to a winner', async () => {
  const before = await loadCreditStateStrict(service, organizationId);
  const result = await loadVerifiedComparison(owner.sb, organizationId, input());
  expect(result.status).toBe('available');
  if (result.status !== 'available') throw new Error('Expected compared evidence');
  expect(calls).toHaveLength(1);
  expect(result.listings).toHaveLength(1);
  const listing = result.listings[0]!;
  expect(listing).toMatchObject({ unitsInOnePurchase: 12, unit: 'each', outcome: { state: 'ok' } });
  expect(listing.comparison).toMatchObject({ state: 'unavailable', bestOfferId: null });
  expect(listing.comparison?.rows).toHaveLength(2);
  for (const row of listing.comparison!.rows) {
    expect(row).toMatchObject({
      packs: '2',
      suppliedUnits: '24',
      excessUnits: '11',
      total: null,
      eligible: false,
    });
    expect(row.reasons).toEqual(
      expect.arrayContaining([
        'tax_unverified',
        'fees_unverified',
        'quantity_costs_unverified',
        'destination_ineligible',
      ]),
    );
    expect(row.reasons).not.toContain('timing_unverified');
    expect(row.evidenceIds).toContain(`selected-listing:${identifierId}`);
    expect(row.evidenceIds.some((id) => id.startsWith('zinc:amazon:B000TEST01:'))).toBe(true);
  }
  const after = await loadCreditStateStrict(service, organizationId);
  expect(before.availableMicros - after.availableMicros).toBe(10_000);
  for (const rows of await Promise.all([
    service.from('inventory_changes').select('id').eq('organization_id', organizationId),
    owner.sb.from('purchase_facts_v1').select('id').eq('organization_id', organizationId),
    owner.sb.from('retailer_orders').select('id').eq('organization_id', organizationId),
  ])) {
    expect(rows.error).toBeNull();
    expect(rows.data).toEqual([]);
  }
  const stock = await owner.sb
    .from('inventory_items')
    .select('quantity_on_hand')
    .eq('organization_id', organizationId);
  expect(stock.error).toBeNull();
  expect(stock.data).toEqual([{ quantity_on_hand: 0 }]);
});

it('enforces real tenant and staff boundaries and skips a quote when no purchase is needed', async () => {
  const before = await loadCreditStateStrict(service, organizationId);
  const denied = await loadVerifiedComparison(staff.sb, organizationId, input(staff));
  expect(denied).toMatchObject({
    status: 'available',
    listings: [
      { outcome: { state: 'skipped', reason: 'live_check_not_allowed' }, comparison: null },
    ],
  });
  expect(await loadVerifiedComparison(outsider.sb, organizationId, input(outsider))).toEqual({
    status: 'no_confirmed_listing',
  });
  expect(await loadVerifiedComparison(owner.sb, foreignOrgId, input())).toEqual({
    status: 'no_confirmed_listing',
  });
  expect(
    await loadVerifiedComparison(owner.sb, organizationId, { ...input(), productId: randomUUID() }),
  ).toEqual({ status: 'no_confirmed_listing' });
  expect(await loadVerifiedComparison(owner.sb, organizationId, input(owner, null))).toMatchObject({
    status: 'no_purchase_needed',
    listings: [{ outcome: { state: 'skipped', reason: 'no_purchase_needed' } }],
  });
  expect(calls).toHaveLength(0);
  expect((await loadCreditStateStrict(service, organizationId)).availableMicros).toBe(
    before.availableMicros,
  );
});

it('keeps late, used and cached quotes ineligible through the real normalization/comparison chain', async () => {
  response.offers![0]!.shipping_options = [{ price: 0, delivery_days: { min: 20, max: 21 } }];
  response.offers![1]!.condition = 'used';
  const result = await loadVerifiedComparison(owner.sb, organizationId, input());
  if (result.status !== 'available') throw new Error('Expected compared evidence');
  const comparison = result.listings[0]!.comparison!;
  expect(comparison.bestOfferId).toBeNull();
  expect(comparison.rows.some((row) => row.reasons.includes('arrives_after_shortage'))).toBe(true);
  expect(comparison.rows.some((row) => row.reasons.includes('different_product'))).toBe(true);
  response.timestamp! -= 7200;
  const cached = await loadVerifiedComparison(owner.sb, organizationId, input());
  if (cached.status !== 'available') throw new Error('Expected compared evidence');
  expect(
    cached.listings[0]!.comparison!.rows.every((row) =>
      row.reasons.includes('stale_or_future_quote'),
    ),
  ).toBe(true);
  expect(cached.listings[0]!.comparison!.bestOfferId).toBeNull();
  expect(calls).toHaveLength(2);
});

it('preserves genuine zero offers versus unavailable provider with bounded HTTP retries and no failed-call charge', async () => {
  response.offers = [];
  const empty = await loadVerifiedComparison(owner.sb, organizationId, input());
  expect(empty).toMatchObject({
    status: 'available',
    listings: [{ outcome: { state: 'no_offers' } }],
  });
  const before = await loadCreditStateStrict(service, organizationId);
  calls.length = 0;
  responseStatus = 429;
  const unavailable = await loadVerifiedComparison(owner.sb, organizationId, input());
  expect(unavailable).toMatchObject({
    status: 'available',
    listings: [{ outcome: { state: 'temporarily_unavailable' } }],
  });
  expect(calls).toHaveLength(3);
  expect((await loadCreditStateStrict(service, organizationId)).availableMicros).toBe(
    before.availableMicros,
  );
});

it('does not call the provider after the real organization credit ledger is exhausted', async () => {
  const spent = await service.rpc('record_ai_spend', {
    p_org: organizationId,
    p_model: 'local-exhaustion-fixture',
    p_provider: 'zinc',
    p_kind: 'research',
    p_input_tokens: 0,
    p_output_tokens: 0,
    p_cache_read_tokens: 0,
    p_cache_write_tokens: 0,
    p_cost_micros: 1_000_000_000,
  });
  expect(spent.error).toBeNull();
  expect((await loadCreditStateStrict(service, organizationId)).blocked).toBe(true);
  const denied = await loadVerifiedComparison(owner.sb, organizationId, input());
  expect(denied).toMatchObject({
    status: 'available',
    listings: [{ outcome: { state: 'skipped', reason: 'live_check_not_allowed' } }],
  });
  expect(calls).toHaveLength(0);
});
