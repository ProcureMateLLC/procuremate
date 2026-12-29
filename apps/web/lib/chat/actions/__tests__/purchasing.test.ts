import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { ActionProposal } from '@procuremate/shared-types';
import { ToolError } from '@/lib/chat/sanitize';
import type { OrderExecution } from '@/lib/buy/order-execution-load';
import type { PastOrderRow } from '@/lib/recommendations/reads';
import type * as Commands from '@/lib/recommendations/commands';
import type * as Thresholds from '@/lib/par/threshold-proposals';
import type { ToolResult } from '@/lib/chat/types';
import {
  acceptReorderThreshold,
  listApprovedOrdersRead,
  listReorderProposalsRead,
  markRecPurchased,
  rejectReorderThreshold,
} from '../purchasing';
import type { ActionContext } from '../index';

// Only the IO seams are faked. The lifecycle rules (`lifecycleActions`,
// `lifecyclePill`) and the basis wording (`describeThresholdBasis`) stay real —
// they are the facts these cards are meant to state.
vi.mock('@/lib/recommendations/reads', () => ({ listPastOrders: vi.fn() }));
vi.mock('@/lib/buy/order-execution-load', () => ({ loadOrderExecutions: vi.fn() }));
vi.mock('@/lib/recommendations/commands', async (importOriginal) => ({
  ...(await importOriginal<typeof Commands>()),
  markRecommendationPurchased: vi.fn(),
}));
vi.mock('@/lib/par/threshold-proposals', async (importOriginal) => ({
  ...(await importOriginal<typeof Thresholds>()),
  listPendingThresholdProposals: vi.fn(),
  acceptThresholdProposal: vi.fn(),
  rejectThresholdProposal: vi.fn(),
}));

import { loadOrderExecutions } from '@/lib/buy/order-execution-load';
import {
  acceptThresholdProposal,
  listPendingThresholdProposals,
  rejectThresholdProposal,
  ThresholdProposalError,
} from '@/lib/par/threshold-proposals';
import {
  markRecommendationPurchased,
  RecommendationCommandError,
} from '@/lib/recommendations/commands';
import { listPastOrders } from '@/lib/recommendations/reads';

const REC = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
const PROPOSAL = '33333333-3333-4333-8333-333333333333';

const session = {
  userId: 'u-1',
  email: 'manager@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

/** Rows the two confirms read back after their write, keyed by table. */
interface ReadBacks {
  recommendations?: { status: string; expected_qty: number | null } | null;
  inventory_items?: { reorder_point: number | null } | null;
}

function ctxWith(readBacks: ReadBacks = {}): ActionContext {
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {
      maybeSingle: () =>
        Promise.resolve({
          data: readBacks[table as keyof ReadBacks] ?? null,
          error: null,
        }),
    };
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    return chain;
  });
  return {
    sb: { from } as unknown as SupabaseClient<Database>,
    session,
    origin: 'http://test',
  };
}

const ctx = ctxWith();

function order(over: Partial<PastOrderRow> = {}): PastOrderRow {
  return {
    id: REC,
    inventory_item_id: ITEM,
    invoice_id: null,
    status: 'accepted',
    accepted_at: '2026-09-10T00:00:00.000Z',
    updated_at: '2026-09-10T00:00:00.000Z',
    source_url: null,
    current_unit_price: null,
    suggested_unit_price: 9.5,
    est_annual_savings: null,
    expected_qty: null,
    received_qty: null,
    inventory_items: { display_name: 'Nitrile Gloves', category: 'consumable' },
    suggested_vendor: { name: 'CheaperCo', website: null },
    ...over,
  };
}

function execution(over: Partial<OrderExecution> = {}): OrderExecution {
  return {
    providerOrderId: 'zinc-1',
    status: 'placed',
    retailer: 'amazon',
    trackingNumber: null,
    carrier: null,
    estimatedDelivery: null,
    errorMessage: null,
    ...over,
  };
}

function proposal(over: Partial<Thresholds.PendingThresholdProposal> = {}) {
  return {
    id: PROPOSAL,
    inventoryItemId: ITEM,
    itemName: 'Nitrile Gloves',
    roomName: 'Stock Room',
    suggestedValue: 40,
    currentTarget: 12,
    basis: {
      kind: 'burn-rate' as const,
      burnRatePerDay: 2,
      leadDays: 3,
      source: 'engine v1',
    },
    reason: 'Based on 2.00 units/day × 3-day lead time + 50% safety buffer',
    proposedAt: '2026-09-01T00:00:00.000Z',
    ...over,
  };
}

/** The staged envelope, or a failure if the builder returned something else. */
function staged(result: ToolResult): ActionProposal {
  if (result.kind !== 'write' || result.proposal.tool !== 'action') {
    throw new Error('expected an action proposal');
  }
  return result.proposal;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadOrderExecutions).mockResolvedValue(new Map());
});

// ── the money line ──────────────────────────────────────────────────────────

describe('the purchasing cluster never spends', () => {
  it('exposes exactly the three non-spending actions and their two reads', () => {
    expect(
      [markRecPurchased, acceptReorderThreshold, rejectReorderThreshold].map((a) => a.kind),
    ).toEqual(['recommendation.mark-purchased', 'par.accept-threshold', 'par.reject-threshold']);
    expect(
      [markRecPurchased, acceptReorderThreshold, rejectReorderThreshold].map((a) => a.tool.name),
    ).toEqual(['mark-rec-purchased', 'accept-reorder-threshold', 'reject-reorder-threshold']);
    expect([listApprovedOrdersRead, listReorderProposalsRead].map((r) => r.tool.name)).toEqual([
      'list-approved-orders',
      'list-reorder-proposals',
    ]);
  });

  it('says on every card that nothing is ordered or charged', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 12 })], count: 1 });
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    const cards = await Promise.all([
      markRecPurchased.build(ctx, { recommendationId: REC }),
      acceptReorderThreshold.build(ctx, { proposalId: PROPOSAL }),
      rejectReorderThreshold.build(ctx, { proposalId: PROPOSAL }),
    ]);
    for (const card of cards) {
      expect(staged(card).display.consequence).toMatch(/does not order|nothing is ordered/i);
    }
  });
});

// ── mark-rec-purchased ──────────────────────────────────────────────────────

describe('mark-rec-purchased', () => {
  it('is admin-only, like the route that refuses staff by role', () => {
    // POST /api/recommendations/[id]/mark-purchased refuses `role === 'staff'`
    // outright, and rec_lifecycle_mark_purchased's capability is seeded for
    // owner and manager only — the same population, declared the route's way.
    expect(markRecPurchased.tool.adminOnly).toBe(true);
    expect(markRecPurchased.tool.capability).toBeUndefined();
  });

  it('stages the purchase a human already made, with the quantity editable and unrepeated', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 12 })], count: 1 });
    const card = staged(await markRecPurchased.build(ctx, { recommendationId: REC }));
    expect(card.display.title).toBe('Record that you bought Nitrile Gloves');
    expect(card.display.rows).toEqual([
      { label: 'Item', value: 'Nitrile Gloves' },
      { label: 'Vendor', value: 'CheaperCo' },
      { label: 'Status', value: 'Approved → Awaiting receipt' },
    ]);
    expect(card.numbers).toEqual([
      { key: 'expectedQty', label: 'How many you bought', value: 12, min: 1 },
    ]);
    // The editable number is never also a row (it would render twice once resolved).
    expect(card.display.rows.map((r) => r.value)).not.toContain('12');
    expect(card.payload).toEqual({ recommendationId: REC, expectedQty: 12 });
  });

  it('says plainly that it neither orders nor charges', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 4 })], count: 1 });
    const card = staged(await markRecPurchased.build(ctx, { recommendationId: REC }));
    expect(card.display.consequence).toBe(
      'This only records a purchase you already made — it does not order anything and does not charge anything. The order then shows as on the way, and counts change only when someone checks the delivery in.',
    );
  });

  it('prefers the quantity the user gave over the one on file', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 12 })], count: 1 });
    const card = staged(
      await markRecPurchased.build(ctx, { recommendationId: REC, expectedQty: 5 }),
    );
    expect(card.numbers?.[0]?.value).toBe(5);
    expect(card.payload).toMatchObject({ expectedQty: 5 });
  });

  it('asks how many rather than guessing when nothing is on file', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order()], count: 1 });
    await expect(markRecPurchased.build(ctx, { recommendationId: REC })).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringContaining('How many'),
    });
  });

  it('refuses an order the store already placed — the lifecycle moves on by itself', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 3 })], count: 1 });
    vi.mocked(loadOrderExecutions).mockResolvedValue(new Map([[REC, execution()]]));
    await expect(markRecPurchased.build(ctx, { recommendationId: REC })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'the store already placed that order (Amazon) — it moves on by itself, nothing to record',
    });
  });

  it('says a store order still being placed is still being placed, not placed', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 3 })], count: 1 });
    for (const status of ['pending', 'placing'] as const) {
      vi.mocked(loadOrderExecutions).mockResolvedValue(
        new Map([[REC, execution({ status, providerOrderId: null })]]),
      );
      await expect(markRecPurchased.build(ctx, { recommendationId: REC })).rejects.toMatchObject({
        category: 'invalid input',
        detail:
          'that order is still being placed through Amazon — it moves on by itself once the store confirms, nothing to record',
      });
    }
  });

  it('never tells anyone a failed store order is on its way — nothing was bought', async () => {
    // The webhook reverts a failed order's rec to accepted so it can be ordered
    // again; the tab still hides "Mark purchased" because a store order exists,
    // so the card refuses too — but with the true sentence about money.
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 3 })], count: 1 });
    vi.mocked(loadOrderExecutions).mockResolvedValue(
      new Map([[REC, execution({ status: 'failed', errorMessage: 'Payment declined' })]]),
    );
    await expect(markRecPurchased.build(ctx, { recommendationId: REC })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'the Amazon order failed: Payment declined — nothing was bought through the store, and a store order cannot be marked bought here. Order it again from the cart on the Buy board; if it was bought another way, check it in when it arrives',
    });
  });

  it('says the same of a cancelled store order, with no reason when none was recorded', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 3 })], count: 1 });
    vi.mocked(loadOrderExecutions).mockResolvedValue(
      new Map([[REC, execution({ status: 'cancelled', retailer: 'walmart' })]]),
    );
    await expect(markRecPurchased.build(ctx, { recommendationId: REC })).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'the Walmart order cancelled — nothing was bought through the store, and a store order cannot be marked bought here. Order it again from the cart on the Buy board; if it was bought another way, check it in when it arrives',
    });
  });

  it('refuses an order that is not waiting to be bought', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({
      items: [order({ status: 'awaiting_receipt', expected_qty: 3 })],
      count: 1,
    });
    await expect(markRecPurchased.build(ctx, { recommendationId: REC })).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringContaining('Awaiting receipt'),
    });
  });

  it('refuses an id that is not one of this org’s orders', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [], count: 0 });
    await expect(markRecPurchased.build(ctx, { recommendationId: REC })).rejects.toBeInstanceOf(
      ToolError,
    );
    await expect(markRecPurchased.build(ctx, { recommendationId: REC })).rejects.toMatchObject({
      category: 'not found',
    });
  });

  it('writes through the shared command and names what actually landed', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 12 })], count: 1 });
    vi.mocked(markRecommendationPurchased).mockResolvedValue({ purchased: true });
    const withRow = ctxWith({
      recommendations: { status: 'awaiting_receipt', expected_qty: 8 },
    });
    const receipt = await markRecPurchased.confirm(withRow, {
      recommendationId: REC,
      expectedQty: 8,
    });
    expect(markRecommendationPurchased).toHaveBeenCalledWith(withRow.sb, {
      recommendationId: REC,
      organizationId: 'org-1',
      expectedQty: 8,
    });
    // 8, not the 12 the card was staged with: the receipt states the row as it is.
    expect(receipt).toBe('✓ Recorded 8 × Nitrile Gloves as bought — awaiting receipt.');
  });

  it('does not claim a purchase someone else recorded between the re-read and the write', async () => {
    // The grounding read still saw "accepted", then a colleague pressed Mark
    // purchased on the Orders tab; the command replayed without writing. The
    // card's 8 never landed — the row carries the colleague's 20.
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 20 })], count: 1 });
    vi.mocked(markRecommendationPurchased).mockResolvedValue({ purchased: true });
    const receipt = await markRecPurchased.confirm(
      ctxWith({ recommendations: { status: 'awaiting_receipt', expected_qty: 20 } }),
      { recommendationId: REC, expectedQty: 8 },
    );
    expect(receipt).toBe(
      'Someone already recorded Nitrile Gloves as bought (20) — nothing changed, and the 8 on this card was not saved.',
    );
    expect(receipt).not.toContain('✓');
  });

  it('says so too when the other record left no quantity on the order', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 8 })], count: 1 });
    vi.mocked(markRecommendationPurchased).mockResolvedValue({ purchased: true });
    const receipt = await markRecPurchased.confirm(
      ctxWith({ recommendations: { status: 'awaiting_receipt', expected_qty: null } }),
      { recommendationId: REC, expectedQty: 8 },
    );
    expect(receipt).toBe(
      'Someone already recorded Nitrile Gloves as bought — nothing changed, and the 8 on this card was not saved.',
    );
  });

  it('refuses at confirm when someone marked it bought in between', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({
      items: [order({ status: 'awaiting_receipt', expected_qty: 12 })],
      count: 1,
    });
    await expect(
      markRecPurchased.confirm(ctx, { recommendationId: REC, expectedQty: 12 }),
    ).rejects.toMatchObject({ category: 'invalid input' });
    expect(markRecommendationPurchased).not.toHaveBeenCalled();
  });

  it('relays the command’s own refusal instead of a bare category', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 2 })], count: 1 });
    vi.mocked(markRecommendationPurchased).mockRejectedValue(
      new RecommendationCommandError(
        'conflict',
        'conflict: Recommendation changed. Refresh and try again',
      ),
    );
    await expect(
      markRecPurchased.confirm(ctx, { recommendationId: REC, expectedQty: 2 }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Recommendation changed. Refresh and try again',
    });
  });

  it('turns the command’s id-shaped 404 into the grounding sentence', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 2 })], count: 1 });
    vi.mocked(markRecommendationPurchased).mockRejectedValue(
      new RecommendationCommandError('not_found', 'not found: Recommendation'),
    );
    await expect(
      markRecPurchased.confirm(ctx, { recommendationId: REC, expectedQty: 2 }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: expect.stringContaining('list-approved-orders'),
    });
  });

  it('bounds the editable quantity in the payload schema too', () => {
    expect(
      markRecPurchased.payloadSchema.safeParse({ recommendationId: REC, expectedQty: 0 }).success,
    ).toBe(false);
    expect(
      markRecPurchased.payloadSchema.safeParse({ recommendationId: REC, expectedQty: 1.5 }).success,
    ).toBe(false);
    expect(
      markRecPurchased.payloadSchema.safeParse({ recommendationId: REC, expectedQty: 3 }).success,
    ).toBe(true);
  });
});

// ── list-approved-orders ────────────────────────────────────────────────────

describe('list-approved-orders', () => {
  it('returns only orders still waiting to be bought, flagging store-placed ones', async () => {
    const other = '44444444-4444-4444-8444-444444444444';
    vi.mocked(listPastOrders).mockResolvedValue({
      items: [
        order({ expected_qty: 12 }),
        order({ id: other, status: 'accepted', expected_qty: 6 }),
        order({ id: 'x', status: 'received' }),
      ],
      count: 3,
    });
    vi.mocked(loadOrderExecutions).mockResolvedValue(new Map([[other, execution()]]));
    const result = await listApprovedOrdersRead.run(ctx, {});
    const { orders } = result.data as { orders: Record<string, unknown>[] };
    expect(result.resultCount).toBe(2);
    expect(orders[0]).toEqual({
      recommendationId: REC,
      itemName: 'Nitrile Gloves',
      vendorName: 'CheaperCo',
      expectedQty: 12,
      approvedAt: '2026-09-10T00:00:00.000Z',
      canMarkPurchased: true,
      storeOrder: null,
    });
    expect(orders[1]).toMatchObject({
      canMarkPurchased: false,
      storeOrder: 'Placed through Amazon — it moves on by itself',
    });
  });

  it('says in plain words what each store order did — a failed one bought nothing', async () => {
    const placing = '55555555-5555-4555-8555-555555555551';
    const failed = '55555555-5555-4555-8555-555555555552';
    const cancelled = '55555555-5555-4555-8555-555555555553';
    vi.mocked(listPastOrders).mockResolvedValue({
      items: [placing, failed, cancelled].map((id) => order({ id, expected_qty: 4 })),
      count: 3,
    });
    vi.mocked(loadOrderExecutions).mockResolvedValue(
      new Map([
        [placing, execution({ status: 'placing', providerOrderId: null })],
        [failed, execution({ status: 'failed', errorMessage: 'Item out of stock' })],
        [cancelled, execution({ status: 'cancelled' })],
      ]),
    );
    const { orders } = (await listApprovedOrdersRead.run(ctx, {})).data as {
      orders: { canMarkPurchased: boolean; storeOrder: string | null }[];
    };
    expect(orders.map((o) => o.storeOrder)).toEqual([
      'Still being placed through Amazon',
      'The Amazon order failed: Item out of stock — nothing was bought through the store',
      'The Amazon order cancelled — nothing was bought through the store',
    ]);
    expect(orders.every((o) => !o.canMarkPurchased)).toBe(true);
  });

  it('never tells the model a false flag means the order was placed', () => {
    const { description } = listApprovedOrdersRead.tool;
    expect(description).not.toMatch(/was placed through a connected store/);
    expect(description).toMatch(/failed or was cancelled bought NOTHING/);
  });

  it('does not promise staff an action the loop refuses them', async () => {
    // mark-rec-purchased is admin-only, so for staff the flag is false even on
    // an order with no store order behind it.
    vi.mocked(listPastOrders).mockResolvedValue({ items: [order({ expected_qty: 12 })], count: 1 });
    const staff: ActionContext = { ...ctx, session: { ...session, role: 'staff' } };
    const { orders } = (await listApprovedOrdersRead.run(staff, {})).data as {
      orders: { canMarkPurchased: boolean; storeOrder: string | null }[];
    };
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ canMarkPurchased: false, storeOrder: null });
  });

  it('skips the execution lookup when nothing is waiting to be bought', async () => {
    vi.mocked(listPastOrders).mockResolvedValue({
      items: [order({ status: 'reconciled' })],
      count: 1,
    });
    const result = await listApprovedOrdersRead.run(ctx, {});
    expect(loadOrderExecutions).not.toHaveBeenCalled();
    expect(result.resultCount).toBe(0);
  });
});

// ── accept-reorder-threshold ────────────────────────────────────────────────

describe('accept-reorder-threshold', () => {
  it('carries the capability its RPC checks, not a role gate', () => {
    // confirm_reorder_threshold raises `forbidden: capability` unless the caller
    // has settings.write; the route itself has no role gate.
    expect(acceptReorderThreshold.tool.capability).toBe('settings.write');
    expect(acceptReorderThreshold.tool.adminOnly).toBeUndefined();
    expect(rejectReorderThreshold.tool.capability).toBe('settings.write');
    expect(rejectReorderThreshold.tool.adminOnly).toBeUndefined();
  });

  it('shows the current target beside the reason and makes the new one editable', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    const card = staged(await acceptReorderThreshold.build(ctx, { proposalId: PROPOSAL }));
    expect(listPendingThresholdProposals).toHaveBeenCalledWith(ctx.sb, 'org-1', {
      proposalId: PROPOSAL,
    });
    expect(card.display.title).toBe('Set the target level for Nitrile Gloves');
    expect(card.display.rows).toEqual([
      { label: 'Item', value: 'Nitrile Gloves' },
      { label: 'Room', value: 'Stock Room' },
      { label: 'Current target', value: '12' },
      { label: 'Why', value: 'Based on 2.00 units/day × 3-day lead time + 50% safety buffer' },
    ]);
    expect(card.numbers).toEqual([
      { key: 'finalValue', label: 'New target level', value: 40, min: 1 },
    ]);
    expect(card.display.rows.map((r) => r.value)).not.toContain('40');
    expect(card.display.consequence).toBe(
      'Changes when this item counts as low and how much the Buy board suggests buying or moving for it — stock below the new target can show up on the Buy board or the Move tab. Nothing is ordered and no count changes.',
    );
  });

  it('never tells the user a target has no effect beyond the low flag', async () => {
    // A target is the par the reorder engine sizes buys and moves against, and
    // set-item-targets already says so — two cards writing a target must not
    // describe its effect in opposite ways.
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    const card = staged(await acceptReorderThreshold.build(ctx, { proposalId: PROPOSAL }));
    expect(card.display.consequence).not.toMatch(/nothing else/i);
    expect(acceptReorderThreshold.tool.description).not.toMatch(/nothing else/i);
    expect(acceptReorderThreshold.tool.description).toMatch(/Buy board or the Move tab/);
  });

  it('says a par-less row has no target yet rather than printing a zero', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([
      proposal({ currentTarget: 0, roomName: null }),
    ]);
    const card = staged(await acceptReorderThreshold.build(ctx, { proposalId: PROPOSAL }));
    expect(card.display.rows).toContainEqual({ label: 'Current target', value: 'None yet' });
    expect(card.display.rows.map((r) => r.label)).not.toContain('Room');
  });

  it('lets the model override the suggested number', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    const card = staged(
      await acceptReorderThreshold.build(ctx, { proposalId: PROPOSAL, finalValue: 25 }),
    );
    expect(card.numbers?.[0]?.value).toBe(25);
    expect(card.payload).toEqual({ proposalId: PROPOSAL, finalValue: 25 });
  });

  it('refuses a proposal that is gone or already decided', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([]);
    await expect(acceptReorderThreshold.build(ctx, { proposalId: PROPOSAL })).rejects.toMatchObject(
      { category: 'not found' },
    );
  });

  it('writes through the shared seam and reads the landed target back', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    const withRow = ctxWith({ inventory_items: { reorder_point: 40 } });
    const receipt = await acceptReorderThreshold.confirm(withRow, {
      proposalId: PROPOSAL,
      finalValue: 40,
    });
    expect(acceptThresholdProposal).toHaveBeenCalledWith(withRow.sb, {
      proposalId: PROPOSAL,
      finalValue: 40,
    });
    // "below", not "at or below": status and the reorder engine both treat a
    // count exactly at the target as fine.
    expect(receipt).toBe(
      '✓ Set the target for Nitrile Gloves in Stock Room to 40 — it counts as low below that.',
    );
  });

  it('keeps a capability refusal a permission refusal', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    vi.mocked(acceptThresholdProposal).mockRejectedValue(
      new ThresholdProposalError('forbidden: capability'),
    );
    await expect(
      acceptReorderThreshold.confirm(ctx, { proposalId: PROPOSAL, finalValue: 40 }),
    ).rejects.toMatchObject({ category: 'permission denied' });
  });

  it('does not call a lost race a permission problem', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    vi.mocked(acceptThresholdProposal).mockRejectedValue(
      new ThresholdProposalError('forbidden: proposal not in org or not pending'),
    );
    await expect(
      acceptReorderThreshold.confirm(ctx, { proposalId: PROPOSAL, finalValue: 40 }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: expect.stringContaining('already decided'),
    });
  });
});

// ── reject-reorder-threshold ────────────────────────────────────────────────

describe('reject-reorder-threshold', () => {
  it('shows the suggestion it is turning down and changes no number', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    const card = staged(await rejectReorderThreshold.build(ctx, { proposalId: PROPOSAL }));
    expect(card.display.title).toBe('Dismiss the target suggestion for Nitrile Gloves');
    expect(card.display.rows).toEqual([
      { label: 'Item', value: 'Nitrile Gloves' },
      { label: 'Room', value: 'Stock Room' },
      { label: 'Current target', value: '12' },
      { label: 'Suggested', value: '40' },
      { label: 'Why', value: 'Based on 2.00 units/day × 3-day lead time + 50% safety buffer' },
    ]);
    expect(card.numbers).toBeUndefined();
    expect(card.display.consequence).toBe(
      'The target stays exactly as it is. Nothing is ordered and no count changes; a later sweep may suggest again.',
    );
  });

  it('dismisses through the shared seam and states the target that remains', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal()]);
    const withRow = ctxWith({ inventory_items: { reorder_point: 12 } });
    const receipt = await rejectReorderThreshold.confirm(withRow, { proposalId: PROPOSAL });
    expect(rejectThresholdProposal).toHaveBeenCalledWith(withRow.sb, { proposalId: PROPOSAL });
    expect(receipt).toBe(
      '✓ Dismissed the suggested target of 40 for Nitrile Gloves — it stays at 12.',
    );
  });

  it('says so when the item still has no target at all', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([proposal({ currentTarget: null })]);
    const receipt = await rejectReorderThreshold.confirm(ctxWith({ inventory_items: null }), {
      proposalId: PROPOSAL,
    });
    expect(receipt).toBe(
      '✓ Dismissed the suggested target of 40 for Nitrile Gloves — it still has no target.',
    );
  });

  it('refuses a proposal someone already decided', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([]);
    await expect(
      rejectReorderThreshold.confirm(ctx, { proposalId: PROPOSAL }),
    ).rejects.toMatchObject({ category: 'not found' });
    expect(rejectThresholdProposal).not.toHaveBeenCalled();
  });
});

// ── list-reorder-proposals ──────────────────────────────────────────────────

describe('list-reorder-proposals', () => {
  it('hands back the pending suggestions the Inventory tab lists', async () => {
    vi.mocked(listPendingThresholdProposals).mockResolvedValue([
      proposal(),
      proposal({
        id: '55555555-5555-4555-8555-555555555555',
        basis: { kind: 'unknown', source: null },
        reason: 'No reason was recorded with this suggestion',
      }),
    ]);
    const result = await listReorderProposalsRead.run(ctx, {});
    expect(listPendingThresholdProposals).toHaveBeenCalledWith(ctx.sb, 'org-1');
    const { proposals } = result.data as { proposals: Thresholds.PendingThresholdProposal[] };
    expect(result.resultCount).toBe(2);
    // The basis is passed through as the discriminated shape it really is, so
    // the model never reads a self-tuning row as a burn-rate one.
    expect(proposals[0]?.basis.kind).toBe('burn-rate');
    expect(proposals[1]?.basis.kind).toBe('unknown');
  });
});
