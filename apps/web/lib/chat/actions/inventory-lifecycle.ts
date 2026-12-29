/**
 * Taking it back: the two Argus actions for stock that was removed or counted
 * wrong, and the two reads that ground them.
 *
 * `restore-item` mirrors POST /api/inventory/[id]/restore and the Inventory
 * undo toast — which removes and restores a product room by room, so the read
 * returns one line per room and the action takes the ids the user means.
 * `undo-count-change` mirrors POST /api/inventory/changes/[id]/undo and the
 * Activity detail dialog's Undo: the RPC writes a compensating correction
 * rather than editing history, and refuses what is not safe to reverse.
 *
 * Gates are copied from those routes and nothing more: restore carries the
 * `inventory.soft_remove` capability its RPC checks, and undo carries no gate
 * at all because its route and RPC have none — staff undo their own miscounts
 * from the Activity page today, and an adminOnly here would refuse people the
 * button admits.
 */
import { z } from 'zod';
import { ToolError } from '@/lib/chat/sanitize';
import {
  alreadyStockedReason,
  listRecentCountChanges,
  listRemovedInventoryItems,
  type RemovedInventoryItem,
} from '@/lib/inventory/reads';
import { restoreInventoryItem, undoInventoryChange } from '@/lib/inventory/writes';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

/** A room a stock row lives in, for a card that must still read well without one. */
const NO_ROOM = 'no room';

/**
 * A date a person can read. UTC so the card says the same thing on the server
 * that staged it and in the browser that renders it.
 */
function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'an unknown date';
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function whenRow(at: string, who: string | null): string {
  return who ? `${formatWhen(at)} by ${who}` : formatWhen(at);
}

// ── restore-item ────────────────────────────────────────────────────────────

const listRemovedInput = z.object({
  item: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Only removed rows whose name contains this (case-insensitive).'),
});

export const listRemovedItemsRead: ReadDefinition<z.infer<typeof listRemovedInput>> = {
  tool: {
    name: 'list-removed-items',
    description:
      'Stock rows that were removed from inventory — newest removal first, up to 50. ONE LINE PER ROOM: a product removed from three rooms is three rows sharing one canonicalItemId. Each carries id, name, roomName, quantity (what it comes back with — removing never zeroed the count), unit, canonicalItemId, removedAt, removedBy and reason, plus restorable and blockedReason. Only offer to put back a row whose restorable is true; when it is false, blockedReason says why (its product was merged into another, or that room stocks it again) and what to do instead — tell the user that rather than offering the restore. Nothing else can see these: every other inventory read hides removed rows, so use this for "what did we delete", "put the gloves back", and to ground restore-item.',
    inputSchema: listRemovedInput,
  },
  async run(ctx, { item }) {
    const items = await listRemovedInventoryItems(
      ctx.sb,
      ctx.session.organizationId,
      item ? { search: item } : {},
    );
    return { data: { items }, resultCount: items.length };
  },
};

const restoreInput = z.object({
  itemIds: z
    .array(z.string().uuid())
    .min(1)
    .max(50)
    .describe(
      'From list-removed-items. Every id sharing a canonicalItemId puts the product back in every room it was removed from; one id puts back just that room.',
    ),
});
type RestoreInput = z.infer<typeof restoreInput>;

const NOTHING_REMOVED =
  'none of those are removed items — list-removed-items shows what can be put back';

/**
 * The removed rows a card is about. Read straight from `inventory_items` past
 * `removed_at`: `getInventoryItem` and `listInventory` both filter removed rows
 * out, so either would 404 the very row being restored.
 */
async function groundRemoved(
  ctx: ActionContext,
  itemIds: string[],
): Promise<RemovedInventoryItem[]> {
  return listRemovedInventoryItems(ctx.sb, ctx.session.organizationId, { ids: itemIds });
}

/**
 * `restore_inventory_item` says `forbidden: item not found in org or not
 * removed` for a row that is already back, which the prefix map would relay as
 * "permission denied" — the wrong thing to tell someone whose only mistake was
 * being second. The HTTP route special-cases the same substring (409
 * `not_removed`); this is its receipt-side twin.
 *
 * A unique violation on the one-live-row-per-product-per-room index means the
 * room was stocked again after the grounding read said the row could come
 * back. It carries no house prefix, so unmapped it would read "temporary
 * failure" — inviting a retry that can never succeed.
 */
function restoreRefusal(err: unknown, row: RemovedInventoryItem): unknown {
  if (err instanceof Error && err.message.includes('not found in org or not removed')) {
    return new ToolError('invalid input', 'that item is already back in inventory');
  }
  if (err instanceof Error && err.message.includes('inventory_items_org_canonical_room_uidx')) {
    return new ToolError('invalid input', alreadyStockedReason(row.name, row.roomName));
  }
  return refusalToToolError(err);
}

export const restoreItem: ActionDefinition<RestoreInput, RestoreInput> = {
  kind: 'inventory.restore',
  tool: {
    name: 'restore-item',
    capability: 'inventory.soft_remove',
    description:
      'Put removed stock rows back into inventory. Ground the ids with list-removed-items; pass every id sharing a canonicalItemId to bring the product back in every room it was removed from, or one id for a single room. Each row returns with the quantity it had — removing never zeroed the count. Refuses an id that is not currently removed, ids belonging to different products, and any row list-removed-items marks not restorable (its blockedReason is the answer to give). Reorder suggestions that the removal cancelled do NOT come back. Anyone who can remove an item can put it back. Stages a card the user confirms.',
    inputSchema: restoreInput,
  },
  payloadSchema: restoreInput,

  async build(ctx, { itemIds }) {
    const rows = await groundRemoved(ctx, itemIds);
    if (rows.length === 0) throw new ToolError('not found', NOTHING_REMOVED);
    if (rows.length !== itemIds.length) {
      // Staging a card for a subset would promise less than the user asked for
      // without saying so; the model re-grounds and asks again instead.
      throw new ToolError(
        'invalid input',
        `only ${rows.length} of those ${itemIds.length} ids is a removed item — list-removed-items shows what can be put back`,
      );
    }
    // A merged-away product or a room stocked again: the read carries the
    // verdict and its reason, and one room refused refuses the card for the
    // same reason a subset would.
    const blocked = rows.find((r) => r.blockedReason !== null)?.blockedReason;
    if (blocked) throw new ToolError('invalid input', blocked);
    // One card names one item: the title, the receipt, and the consequence all
    // speak about a single product.
    const products = new Set(rows.map((r) => r.canonicalItemId ?? r.name));
    if (products.size > 1) {
      throw new ToolError(
        'invalid input',
        'restore one item at a time — those ids are different products',
      );
    }
    const first = rows[0]!;
    const total = rows.reduce((sum, r) => sum + r.quantity, 0);
    const reasons = [...new Set(rows.flatMap((r) => (r.reason ? [r.reason] : [])))];
    const whereRow =
      rows.length === 1
        ? { label: 'Room', value: first.roomName ?? NO_ROOM }
        : {
            label: 'Rooms',
            value: rows.map((r) => `${r.roomName ?? NO_ROOM} (${r.quantity})`).join(', '),
          };
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'inventory.restore',
        display: {
          title: `Restore ${first.name}`,
          rows: [
            { label: 'Item', value: first.name },
            whereRow,
            { label: 'Quantity', value: String(total) },
            // Rows come back newest-removal-first, so the first one dates the removal.
            { label: 'Removed', value: whenRow(first.removedAt, first.removedBy) },
            ...(reasons.length > 0 ? [{ label: 'Reason', value: reasons.join('; ') }] : []),
          ],
          consequence:
            'The item counts toward stock again at the quantity it had when it was removed. Reorder suggestions the removal cancelled stay cancelled.',
        },
        payload: { itemIds },
      },
    };
  },

  async confirm(ctx, { itemIds }) {
    // Read fresh and org-scoped: the receipt names the rows as they are now,
    // and an id from another org — or one someone already put back — stops here.
    const before = await groundRemoved(ctx, itemIds);
    if (before.length === 0) throw new ToolError('not found', NOTHING_REMOVED);
    // Re-checked, not trusted from staging: a merge or a re-stock since then
    // stops the restore before anything is written.
    const blocked = before.find((r) => r.blockedReason !== null)?.blockedReason;
    if (blocked) throw new ToolError('invalid input', blocked);
    const name = before[0]!.name;
    // Row by row, like the undo toast: there is no batch restore RPC, so a
    // failure on one room must not hide the rooms that did come back.
    const settled = await Promise.allSettled(
      before.map((r) => restoreInventoryItem(ctx.sb, { itemId: r.id })),
    );
    // The receipt's numbers come from the rows as they now stand, not from what
    // the card was staged with — restore returns nothing to count.
    const { data, error } = await ctx.sb
      .from('inventory_items')
      .select('id, quantity_on_hand, removed_at')
      .eq('organization_id', ctx.session.organizationId)
      .in(
        'id',
        before.map((r) => r.id),
      );
    if (error) throw new Error(error.message);
    const live = new Map(
      ((data ?? []) as { id: string; quantity_on_hand: number; removed_at: string | null }[]).map(
        (r) => [r.id, r] as const,
      ),
    );
    const back = before.flatMap((r) => {
      const row = live.get(r.id);
      return row?.removed_at === null
        ? [{ id: r.id, room: r.roomName ?? NO_ROOM, quantity: row.quantity_on_hand }]
        : [];
    });
    if (back.length === 0) {
      for (const [i, s] of settled.entries()) {
        if (s.status === 'rejected') throw restoreRefusal(s.reason, before[i]!);
      }
      throw new ToolError('temporary failure', 'the restore did not take — try again');
    }
    // A restore writes no count, so the minute sweep cannot see it.
    scheduleLowStockRefresh(ctx.session.organizationId);
    // Which rows came back is decided by ROW ID, never by room name: two
    // buildings may both have a "Storage", and matching on the name would let a
    // room that came back vouch for its namesake that did not.
    const restoredIds = new Set(back.map((b) => b.id));
    const missed = before.filter((r) => !restoredIds.has(r.id)).map((r) => r.roomName ?? NO_ROOM);
    const total = back.reduce((sum, b) => sum + b.quantity, 0);
    const sentence = `✓ Restored ${name} in ${back.map((b) => b.room).join(', ')} — ${total} on hand.`;
    return missed.length === 0 ? sentence : `${sentence} ${missed.join(', ')} did not come back.`;
  },
};

// ── undo-count-change ───────────────────────────────────────────────────────

const listChangesInput = z.object({
  itemId: z
    .string()
    .uuid()
    .optional()
    .describe('From search-inventory — only this item’s changes.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('How many, newest first. Defaults to 25.'),
});

export const listRecentCountChangesRead: ReadDefinition<z.infer<typeof listChangesInput>> = {
  tool: {
    name: 'list-recent-count-changes',
    description:
      'Applied count changes, newest first (25 by default, 100 at most), optionally for one item: id, itemId, itemName, roomName, delta, quantityOnHand, quantityAfterUndo, source, when, who, plus undoable and blockedReason. This is the ONLY place a change id comes from — ground undo-count-change with it, and only offer a row whose undoable is true; blockedReason says why when it is false. For "who did what" or a room’s activity use timeline-activity instead; this read exists to take one count change back.',
    inputSchema: listChangesInput,
  },
  async run(ctx, { itemId, limit }) {
    const changes = await listRecentCountChanges(ctx.sb, ctx.session.organizationId, {
      ...(itemId ? { itemId } : {}),
      ...(limit ? { limit } : {}),
    });
    return { data: { changes }, resultCount: changes.length };
  },
};

const undoInput = z.object({
  changeId: z.string().uuid().describe('From list-recent-count-changes.'),
});
type UndoInput = z.infer<typeof undoInput>;

const CHANGE_GONE =
  'that count change is no longer there — list-recent-count-changes shows the ones that are';

/** `+6` / `-3`, so a card can never be read backwards. */
function signed(delta: number): string {
  return delta > 0 ? `+${delta}` : String(delta);
}

/**
 * The change a card is about, refusing at build what the RPC would refuse under
 * its lock — the read already carries that verdict and its reason.
 */
async function groundChange(ctx: ActionContext, changeId: string) {
  const [change] = await listRecentCountChanges(ctx.sb, ctx.session.organizationId, { changeId });
  if (!change) throw new ToolError('not found', CHANGE_GONE);
  return change;
}

/**
 * `undo_inventory_change` reports a missing row as `not found: change <uuid>
 * does not exist in this organization` — an id is never shown to a person, so
 * that one gets the grounding sentence instead. Every other prefix already
 * carries a sentence of its own ("a transfer leg cannot be undone").
 */
function undoRefusal(err: unknown): unknown {
  if (err instanceof Error && /^not found:/i.test(err.message)) {
    return new ToolError('not found', CHANGE_GONE);
  }
  return refusalToToolError(err);
}

export const undoCountChange: ActionDefinition<UndoInput, UndoInput> = {
  kind: 'inventory.undo-change',
  tool: {
    name: 'undo-count-change',
    description:
      'Reverse one applied count change by id. Ground it with list-recent-count-changes and only offer a row whose undoable is true. History is never edited: this writes a matching correction, and the original entry stays in Activity marked as corrected. Refuses a correction, a transfer leg (move the stock back instead), a change that was already undone, a reversal that would take the count below zero, and a merge marker that changed no count. Touches only that one stock row, and never removes the item. Stages a card the user confirms.',
    inputSchema: undoInput,
  },
  payloadSchema: undoInput,

  async build(ctx, { changeId }) {
    const change = await groundChange(ctx, changeId);
    if (!change.undoable) {
      throw new ToolError('invalid input', change.blockedReason ?? CHANGE_GONE);
    }
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'inventory.undo-change',
        display: {
          title: `Undo the ${signed(change.delta)} on ${change.itemName}`,
          rows: [
            { label: 'Item', value: change.itemName },
            ...(change.roomName ? [{ label: 'Room', value: change.roomName }] : []),
            { label: 'Change', value: `${signed(change.delta)} (${change.sourceLabel})` },
            { label: 'When', value: whenRow(change.at, change.who) },
            { label: 'Count now', value: String(change.quantityOnHand) },
            { label: 'Count after undo', value: String(change.quantityAfterUndo) },
          ],
          consequence:
            'History is never erased: the entry stays in Activity and a matching correction is added beside it. A correction cannot itself be undone — a mistaken undo is fixed with a plain count adjustment.',
        },
        payload: { changeId },
      },
    };
  },

  async confirm(ctx, { changeId }) {
    // Re-read org-scoped before the write: a change that left the ledger, or one
    // that was never this org's, stops here rather than at the RPC.
    const change = await groundChange(ctx, changeId);
    try {
      await undoInventoryChange(ctx.sb, { changeId });
    } catch (err) {
      throw undoRefusal(err);
    }
    // The RPC returns the correction's id, not a count, so the resulting count
    // is read back — a card staged minutes ago cannot have predicted it.
    const { data, error } = await ctx.sb
      .from('inventory_items')
      .select('quantity_on_hand')
      .eq('organization_id', ctx.session.organizationId)
      .eq('id', change.itemId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const onHand = data?.quantity_on_hand ?? null;
    const sentence = `✓ Undid the ${signed(change.delta)} on ${change.itemName}`;
    return onHand === null ? `${sentence}.` : `${sentence} — ${onHand} on hand.`;
  },
};
