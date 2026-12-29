/**
 * Phase 4 (purchasing): what Argus may do around money — which is nothing that
 * spends any.
 *
 * Every action here either RECORDS a purchase a human already made, or changes
 * the level an item is measured against. Placing a retailer order, submitting a
 * Target purchase intent, and connecting or disconnecting a store are all out of
 * scope by decision: the cart the user approves lives in one browser tab and has
 * no server representation, shipping and tax do not exist before placement, and
 * the connect body carries the user's own store password. A card that claimed a
 * total would be less honest than the drawer that shows one. If a confirm here
 * ever reaches `lib/ordering`, it has left this file's scope.
 *
 * - `mark-rec-purchased` mirrors the Orders tab's "Mark purchased" button and
 *   `POST /api/recommendations/[id]/mark-purchased`, calling the same shared
 *   `markRecommendationPurchased`. It is admin-only because that route refuses
 *   `role === 'staff'` outright, and `rec_lifecycle_mark_purchased`'s capability
 *   (`recommendation.lifecycle`) is seeded for owner and manager only — the same
 *   population, declared the way the route declares it.
 * - `accept-reorder-threshold` / `reject-reorder-threshold` mirror the Inventory
 *   suggestions tab's modal and the two `/api/reorder-proposals/[id]` routes,
 *   through the shared `lib/par/threshold-proposals` seam. Those routes carry no
 *   role gate; their RPCs raise `forbidden: capability` without `settings.write`,
 *   so that exact key is what the tools declare.
 *
 * PM-432 runs through the two target cards: a target level decides when an item
 * counts as low (strictly below it), and it is also the par the reorder engine
 * sizes Buy board and Move tab work from. Neither card orders anything, and both
 * say so rather than letting "target" read as "order more" — or as a number with
 * no effect beyond a colour.
 */
import { z } from 'zod';
import { canAdminister } from '@/lib/auth/permissions';
import { loadOrderExecutions, type OrderExecution } from '@/lib/buy/order-execution-load';
import { lifecycleActions, lifecyclePill, ORDER_STATUSES } from '@/lib/buy/order-lifecycle';
import { ToolError } from '@/lib/chat/sanitize';
import { isOrderableRetailer, retailerLabel } from '@/lib/ordering/retailer';
import {
  acceptThresholdProposal,
  listPendingThresholdProposals,
  rejectThresholdProposal,
  type PendingThresholdProposal,
} from '@/lib/par/threshold-proposals';
import { markRecommendationPurchased } from '@/lib/recommendations/commands';
import { listPastOrders, type PastOrderRow } from '@/lib/recommendations/reads';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

// ── mark-rec-purchased ──────────────────────────────────────────────────────

const NOT_WAITING =
  'that order is not one waiting to be bought — list-approved-orders shows the ones that are';

interface ApprovedOrder {
  row: PastOrderRow;
  itemName: string;
  vendorName: string | null;
  /** The latest store order behind this one, if a connected store was ever asked to place it. */
  execution: OrderExecution | null;
}

/** "Amazon", not "amazon" — the label the store grid uses, or the raw key for a retired store. */
function storeName(execution: OrderExecution): string {
  return isOrderableRetailer(execution.retailer)
    ? retailerLabel(execution.retailer)
    : execution.retailer;
}

/** ": Item out of stock", or nothing — the reason the Orders tab prints beside a failure. */
function failureReason(execution: OrderExecution): string {
  return execution.errorMessage ? `: ${execution.errorMessage}` : '';
}

/**
 * What the store did with an approved order, in plain words, for the read.
 *
 * Only a placed or still-placing store order moves on by itself. A failed or
 * cancelled one bought NOTHING: the webhook has already put the order back to
 * Approved so it can be ordered again, and the Orders tab prints it in red.
 * Reading that as "placed" would tell a manager goods are coming that never will.
 */
function describeStoreOrder(execution: OrderExecution): string {
  const store = storeName(execution);
  switch (execution.status) {
    case 'placed':
      return `Placed through ${store} — it moves on by itself`;
    case 'pending':
    case 'placing':
      return `Still being placed through ${store}`;
    case 'failed':
    case 'cancelled':
      return `The ${store} order ${execution.status}${failureReason(execution)} — nothing was bought through the store`;
  }
}

/**
 * Why a card refuses an order with a store order behind it. The refusal itself
 * stays for every status, because the Orders tab hides "Mark purchased"
 * whenever a store order exists — but the sentence has to be true about money,
 * and for a failed or cancelled store order the true sentence is that nothing
 * was bought, plus the two ways forward.
 */
function storeOrderRefusal(execution: OrderExecution): string {
  const store = storeName(execution);
  switch (execution.status) {
    case 'placed':
      return `the store already placed that order (${store}) — it moves on by itself, nothing to record`;
    case 'pending':
    case 'placing':
      return `that order is still being placed through ${store} — it moves on by itself once the store confirms, nothing to record`;
    case 'failed':
    case 'cancelled':
      return `the ${store} order ${execution.status}${failureReason(execution)} — nothing was bought through the store, and a store order cannot be marked bought here. Order it again from the cart on the Buy board; if it was bought another way, check it in when it arrives`;
  }
}

/**
 * The orders the Orders tab would offer a "Mark purchased" button on: approved,
 * and with no store order behind them. Both conditions come from the same
 * helpers the tab uses (`lifecycleActions`, `loadOrderExecutions`), so the card
 * can never appear where the button does not.
 *
 * `listPastOrders` caps at 50 newest-first, which is exactly what the tab shows
 * — an order it cannot see has no button either.
 */
async function loadApprovedOrders(ctx: ActionContext): Promise<ApprovedOrder[]> {
  const { items } = await listPastOrders(ctx.sb, ctx.session.organizationId);
  const waiting = items.filter((row) => lifecycleActions(row.status).includes('mark-purchased'));
  if (waiting.length === 0) return [];
  const executions = await loadOrderExecutions(
    ctx.sb,
    ctx.session.organizationId,
    waiting.map((row) => row.id),
  );
  return waiting.map((row) => ({
    row,
    itemName: row.inventory_items?.display_name ?? '—',
    vendorName: row.suggested_vendor?.name ?? null,
    execution: executions.get(row.id) ?? null,
  }));
}

/**
 * The one order a card is about, refusing exactly what the tab refuses: an id
 * this org has no order for, one at a status past "approved" (named, so the
 * model can say what happened instead of "no"), and one with a store order
 * behind it — marking a placed one purchased would double-record it, and a
 * failed one has no button on the tab either.
 */
async function groundApprovedOrder(
  ctx: ActionContext,
  recommendationId: string,
): Promise<ApprovedOrder> {
  const { items } = await listPastOrders(ctx.sb, ctx.session.organizationId);
  const row = items.find((order) => order.id === recommendationId);
  if (!row) throw new ToolError('not found', NOT_WAITING);
  if (!lifecycleActions(row.status).includes('mark-purchased')) {
    throw new ToolError(
      'invalid input',
      `that order is already "${lifecyclePill(row.status).label}" — only an approved order is marked bought`,
    );
  }
  const executions = await loadOrderExecutions(ctx.sb, ctx.session.organizationId, [row.id]);
  const execution = executions.get(row.id);
  if (execution) throw new ToolError('invalid input', storeOrderRefusal(execution));
  return {
    row,
    itemName: row.inventory_items?.display_name ?? '—',
    vendorName: row.suggested_vendor?.name ?? null,
    execution: null,
  };
}

/**
 * `markRecommendationPurchased` reports a missing row as `not found:
 * Recommendation` — a bare noun, which would reach the receipt as the whole
 * sentence. Every other prefix it raises already carries one of its own.
 */
function purchaseRefusal(err: unknown): unknown {
  if (err instanceof Error && /^not found:/i.test(err.message)) {
    return new ToolError('not found', NOT_WAITING);
  }
  return refusalToToolError(err);
}

const markPurchasedInput = z.object({
  recommendationId: z.string().uuid().describe('From list-approved-orders.'),
  expectedQty: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('How many were bought. Defaults to the quantity already on the order.'),
});
const markPurchasedPayload = z.object({
  recommendationId: z.string().uuid(),
  expectedQty: z.number().int().positive(),
});

export const markRecPurchased: ActionDefinition<
  z.infer<typeof markPurchasedInput>,
  z.infer<typeof markPurchasedPayload>
> = {
  kind: 'recommendation.mark-purchased',
  tool: {
    name: 'mark-rec-purchased',
    adminOnly: true,
    description:
      'Record that someone already bought an approved order, so it shows as on the way. THIS BUYS NOTHING: it places no order, contacts no store, and charges nothing — it only writes down a purchase a person made elsewhere. Ground the id with list-approved-orders and only offer a row whose canMarkPurchased is true. Give expectedQty when the user says how many were bought; without one the order must already carry a quantity. Refuses an order that is not approved and one with a store order behind it (placed, still placing, failed or cancelled — the refusal says which, and a failed one bought nothing). Counts do not change — they settle when someone checks the delivery in. Owners and managers only. Stages a card the user confirms.',
    inputSchema: markPurchasedInput,
  },
  payloadSchema: markPurchasedPayload,

  async build(ctx, { recommendationId, expectedQty }) {
    const order = await groundApprovedOrder(ctx, recommendationId);
    // Never guessed: the quantity is what reconciliation compares the delivery
    // against, and a wrong one reads as a short shipment later.
    const quantity = expectedQty ?? order.row.expected_qty;
    if (quantity === null) {
      throw new ToolError(
        'invalid input',
        `How many ${order.itemName} were bought? That order has no quantity on it yet.`,
      );
    }
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'recommendation.mark-purchased',
        display: {
          title: `Record that you bought ${order.itemName}`,
          // The quantity is the card's editable number, so it is not a row.
          rows: [
            { label: 'Item', value: order.itemName },
            ...(order.vendorName ? [{ label: 'Vendor', value: order.vendorName }] : []),
            // Both labels come from the lifecycle pill map, so the card and the
            // Orders tab name the same two states the same way.
            {
              label: 'Status',
              value: `${lifecyclePill(order.row.status).label} → ${lifecyclePill('awaiting_receipt').label}`,
            },
          ],
          consequence:
            'This only records a purchase you already made — it does not order anything and does not charge anything. The order then shows as on the way, and counts change only when someone checks the delivery in.',
        },
        payload: { recommendationId, expectedQty: quantity },
        // `min: 1` matches the payload schema, so an edit cannot widen it.
        numbers: [{ key: 'expectedQty', label: 'How many you bought', value: quantity, min: 1 }],
      },
    };
  },

  async confirm(ctx, { recommendationId, expectedQty }) {
    // Re-read org-scoped: an order someone marked bought on the web while this
    // card sat in the thread stops here with a refusal that names its status.
    const order = await groundApprovedOrder(ctx, recommendationId);
    try {
      await markRecommendationPurchased(ctx.sb, {
        recommendationId,
        organizationId: ctx.session.organizationId,
        expectedQty,
      });
    } catch (err) {
      throw purchaseRefusal(err);
    }
    // The command returns only `{ purchased: true }`, so the receipt's numbers
    // come from the row as it now stands.
    const { data, error } = await ctx.sb
      .from('recommendations')
      .select('status, expected_qty')
      .eq('organization_id', ctx.session.organizationId)
      .eq('id', recommendationId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    // The grounding read above does not close the race: if someone records the
    // order between it and the command, the command treats this confirm as a
    // replay and returns without writing. The row tells the two apart. This
    // card always sends a quantity and rec_lifecycle_mark_purchased always
    // lands the one it is given, so any other value on the row — null included
    // — is a purchase someone else recorded. A "✓ Recorded" receipt then would
    // credit Argus with a write it never made and hide that the card's number
    // was dropped. (A race that lands the very same number cannot be told
    // apart, and needs no telling: the row says exactly what the card asked.)
    if (data && data.expected_qty !== expectedQty) {
      const theirs = data.expected_qty === null ? '' : ` (${data.expected_qty})`;
      return `Someone already recorded ${order.itemName} as bought${theirs} — nothing changed, and the ${expectedQty} on this card was not saved.`;
    }
    // Matched against the lifecycle's own list rather than cast into it: the
    // `recommendations` status enum is wider than the order lifecycle, and
    // inventing a pill for one outside it would misstate where the order sits.
    const state = ORDER_STATUSES.find((status) => status === data?.status);
    const sentence = `✓ Recorded ${expectedQty} × ${order.itemName} as bought`;
    return state ? `${sentence} — ${lifecyclePill(state).label.toLowerCase()}.` : `${sentence}.`;
  },
};

export const listApprovedOrdersRead: ReadDefinition<Record<string, never>> = {
  tool: {
    name: 'list-approved-orders',
    description:
      'Approved orders still waiting to be bought — newest first, up to 50 — with recommendationId, itemName, vendorName, expectedQty, approvedAt, canMarkPurchased and storeOrder. This is the ONLY place an id for mark-rec-purchased comes from: list-active-recs shows active and snoozed suggestions and can never return an approved order. Only offer mark-rec-purchased on a row whose canMarkPurchased is true. It is false for staff, who cannot record a purchase, and for any row with a store order behind it; storeOrder (null when there is none) then says in plain words what the store did. A store order that is placed or still being placed moves on by itself. One that failed or was cancelled bought NOTHING — say so plainly, never suggest the items are on the way, and point to the cart on the Buy board to order again.',
    inputSchema: z.object({}),
  },
  async run(ctx) {
    // The same line the mark-rec-purchased tool and its route draw, so the flag
    // never promises a staff user an action the loop will refuse.
    const mayRecord = canAdminister(ctx.session.role);
    const orders = (await loadApprovedOrders(ctx)).map((order) => ({
      recommendationId: order.row.id,
      itemName: order.itemName,
      vendorName: order.vendorName,
      expectedQty: order.row.expected_qty,
      approvedAt: order.row.accepted_at,
      canMarkPurchased: mayRecord && order.execution === null,
      storeOrder: order.execution ? describeStoreOrder(order.execution) : null,
    }));
    return { data: { orders }, resultCount: orders.length };
  },
};

// ── target-level suggestions ────────────────────────────────────────────────

const NO_PROPOSAL =
  'that target suggestion is gone or already decided — list-reorder-proposals shows the pending ones';

const proposalIdInput = z.object({
  proposalId: z.string().uuid().describe('From list-reorder-proposals.'),
});

/** The pending suggestion a card is about, org- and status-scoped by the seam. */
async function groundProposal(
  ctx: ActionContext,
  proposalId: string,
): Promise<PendingThresholdProposal> {
  const [found] = await listPendingThresholdProposals(ctx.sb, ctx.session.organizationId, {
    proposalId,
  });
  if (!found) throw new ToolError('not found', NO_PROPOSAL);
  return found;
}

/** PM-432: null and 0 both mean "no target here" — neither is a level to print. */
function targetLabel(target: number | null): string {
  return (target ?? 0) > 0 ? String(target) : 'None yet';
}

function roomRow(proposal: PendingThresholdProposal): { label: string; value: string }[] {
  return proposal.roomName ? [{ label: 'Room', value: proposal.roomName }] : [];
}

/** " in Stock Room", or nothing — a target is per room and two rooms can share a product. */
function roomPhrase(proposal: PendingThresholdProposal): string {
  return proposal.roomName ? ` in ${proposal.roomName}` : '';
}

/**
 * The target on the row right now. Read after the write so a receipt states
 * what landed rather than what was asked for.
 */
async function readTarget(ctx: ActionContext, inventoryItemId: string): Promise<number | null> {
  const { data, error } = await ctx.sb
    .from('inventory_items')
    .select('reorder_point')
    .eq('organization_id', ctx.session.organizationId)
    .eq('id', inventoryItemId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data?.reorder_point ?? null;
}

/**
 * Both RPCs report a proposal that is no longer pending as `forbidden: proposal
 * not in org or not pending`, which the prefix map would relay as "permission
 * denied" — the wrong thing to tell someone whose only mistake was being second.
 * A real `forbidden: capability` still maps to permission denied.
 */
function thresholdRefusal(err: unknown): unknown {
  if (err instanceof Error && err.message.includes('proposal not in org or not pending')) {
    return new ToolError('invalid input', 'that suggestion was already decided — ask for it again');
  }
  return refusalToToolError(err);
}

const acceptThresholdInput = z.object({
  proposalId: z.string().uuid().describe('From list-reorder-proposals.'),
  finalValue: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('The target to set. Defaults to the suggested value.'),
});
const acceptThresholdPayload = z.object({
  proposalId: z.string().uuid(),
  finalValue: z.number().int().positive(),
});

export const acceptReorderThreshold: ActionDefinition<
  z.infer<typeof acceptThresholdInput>,
  z.infer<typeof acceptThresholdPayload>
> = {
  kind: 'par.accept-threshold',
  tool: {
    name: 'accept-reorder-threshold',
    capability: 'settings.write',
    description:
      'Accept a suggested target level, setting the item’s target to it. Ground the id with list-reorder-proposals first; pass finalValue only when the user wants a different number than the one suggested. A target decides when that item counts as low (below the target, not at it) and how much the Buy board suggests buying or moving for it, so a higher one can put work on the Buy board or the Move tab and a lower one can take it away. It changes no count, buys nothing, and orders nothing. The target is per room, so this sets it on one room’s stock row. Refuses a suggestion that is gone or already decided. Stages a card the user confirms, showing the current target and the reason for the new one.',
    inputSchema: acceptThresholdInput,
  },
  payloadSchema: acceptThresholdPayload,

  async build(ctx, { proposalId, finalValue }) {
    const proposal = await groundProposal(ctx, proposalId);
    const target = finalValue ?? proposal.suggestedValue;
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'par.accept-threshold',
        display: {
          // The new target is the card's editable number, so it is neither a row
          // nor in the title — an edited card would otherwise contradict itself.
          title: `Set the target level for ${proposal.itemName}`,
          rows: [
            { label: 'Item', value: proposal.itemName },
            ...roomRow(proposal),
            { label: 'Current target', value: targetLabel(proposal.currentTarget) },
            // Nobody should accept a number with no provenance.
            { label: 'Why', value: proposal.reason },
          ],
          // Not "nothing else": the target is also the par the reorder engine
          // sizes a buy or a move against, so the card names that effect —
          // the same one set-item-targets names — while saying nothing is bought.
          consequence:
            'Changes when this item counts as low and how much the Buy board suggests buying or moving for it — stock below the new target can show up on the Buy board or the Move tab. Nothing is ordered and no count changes.',
        },
        payload: { proposalId, finalValue: target },
        numbers: [{ key: 'finalValue', label: 'New target level', value: target, min: 1 }],
      },
    };
  },

  async confirm(ctx, { proposalId, finalValue }) {
    // Read fresh: the receipt names the item as it is now, and a suggestion from
    // another org — or one someone decided in the meantime — stops here.
    const proposal = await groundProposal(ctx, proposalId);
    try {
      await acceptThresholdProposal(ctx.sb, { proposalId, finalValue });
    } catch (err) {
      throw thresholdRefusal(err);
    }
    const landed = await readTarget(ctx, proposal.inventoryItemId);
    return `✓ Set the target for ${proposal.itemName}${roomPhrase(proposal)} to ${landed ?? finalValue} — it counts as low below that.`;
  },
};

export const rejectReorderThreshold: ActionDefinition<
  z.infer<typeof proposalIdInput>,
  z.infer<typeof proposalIdInput>
> = {
  kind: 'par.reject-threshold',
  tool: {
    name: 'reject-reorder-threshold',
    capability: 'settings.write',
    description:
      'Turn down a suggested target level, leaving the item’s target exactly as it is. Ground the id with list-reorder-proposals first. Changes no count and orders nothing; a later sweep may suggest again. Refuses a suggestion that is gone or already decided. Stages a card the user confirms.',
    inputSchema: proposalIdInput,
  },
  payloadSchema: proposalIdInput,

  async build(ctx, { proposalId }) {
    const proposal = await groundProposal(ctx, proposalId);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'par.reject-threshold',
        display: {
          title: `Dismiss the target suggestion for ${proposal.itemName}`,
          // No editable number on this card, so the suggested value is a row:
          // turning a number down without seeing it is not a decision.
          rows: [
            { label: 'Item', value: proposal.itemName },
            ...roomRow(proposal),
            { label: 'Current target', value: targetLabel(proposal.currentTarget) },
            { label: 'Suggested', value: String(proposal.suggestedValue) },
            { label: 'Why', value: proposal.reason },
          ],
          consequence:
            'The target stays exactly as it is. Nothing is ordered and no count changes; a later sweep may suggest again.',
        },
        payload: { proposalId },
      },
    };
  },

  async confirm(ctx, { proposalId }) {
    const proposal = await groundProposal(ctx, proposalId);
    try {
      await rejectThresholdProposal(ctx.sb, { proposalId });
    } catch (err) {
      throw thresholdRefusal(err);
    }
    // Read back rather than echo the card: the point of the receipt is that the
    // target is untouched, and that is a claim worth checking.
    const target = await readTarget(ctx, proposal.inventoryItemId);
    const stays = (target ?? 0) > 0 ? `it stays at ${target}` : 'it still has no target';
    return `✓ Dismissed the suggested target of ${proposal.suggestedValue} for ${proposal.itemName} — ${stays}.`;
  },
};

export const listReorderProposalsRead: ReadDefinition<Record<string, never>> = {
  tool: {
    name: 'list-reorder-proposals',
    description:
      'Pending target-level suggestions — the Inventory "suggestions" tab — newest first, up to 50. Each carries id, itemName, roomName, inventoryItemId, currentTarget (null or 0 = no target yet), suggestedValue, reason, proposedAt, and basis. Ground accept-reorder-threshold and reject-reorder-threshold with the id, and quote reason when you offer one. Two sweeps raise these and record different evidence, so basis.kind is "burn-rate", "self-tuning", or "unknown" — read reason rather than assuming a field is there.',
    inputSchema: z.object({}),
  },
  async run(ctx) {
    const proposals = await listPendingThresholdProposals(ctx.sb, ctx.session.organizationId);
    return { data: { proposals }, resultCount: proposals.length };
  },
};
