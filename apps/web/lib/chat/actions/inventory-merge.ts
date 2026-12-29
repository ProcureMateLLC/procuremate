/**
 * Merging duplicate products — the Argus tools behind the Inventory page's
 * merge dialog. `find-duplicate-items` is the dialog's own candidate search
 * (GET /api/inventory/duplicate-check in its merge mode) and grounds BOTH ids;
 * `merge-duplicate-items` calls the same `lib/inventory/merge-command` seam
 * POST /api/inventory/merge does, so the gate, the refusals and the audit row
 * are the route's, not a second implementation.
 *
 * The one thing the card has to get right: the ids name two stock ROWS, but the
 * engine merges the two PRODUCTS those rows belong to, in every room at once
 * and with no undo. So the card names the products, counts the rooms on each
 * side, and says so in the consequence — a card reading "merge this row" would
 * be describing a different, much smaller write than the one it performs.
 */
import { z } from 'zod';
import { ToolError } from '@/lib/chat/sanitize';
import { findDuplicateCandidates } from '@/lib/inventory/duplicate-candidates-load';
import {
  MergeCommandError,
  mergeDuplicateProducts,
  resolveMergePair,
  type ResolvedMergePair,
} from '@/lib/inventory/merge-command';
import { inventoryMergeSchema } from '@/lib/validation/schemas';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

const findDuplicatesInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('The item name to find look-alikes of, as the user says it.'),
});

export const findDuplicateItemsRead: ReadDefinition<z.infer<typeof findDuplicatesInput>> = {
  tool: {
    name: 'find-duplicate-items',
    description:
      "Items whose name looks like the one given — the same search the Inventory page's merge picker runs, in its merge mode: a row with the SAME name under a different product counts (that is the usual duplicate), and a row that still needs identifying is left out because it can't be merged. Returns itemId, displayName, roomName and a 0-1 similarity score, closest first (up to 5). Use it to ground BOTH ids for merge-duplicate-items. It cannot tell you whether two rows are already the same product — merge-duplicate-items refuses the pair if they are.",
    inputSchema: findDuplicatesInput,
  },
  async run(ctx, { name }) {
    // keepExactMatches is what separates the merge picker from the add-flow's
    // "did you mean?" prompt (PM-253); this read exists to ground a merge.
    const candidates = await findDuplicateCandidates(ctx.sb, ctx.session.organizationId, name, {
      keepExactMatches: true,
    });
    return { data: { candidates }, resultCount: candidates.length };
  },
};

const mergeInput = z.object({
  loserItemId: z
    .string()
    .uuid()
    .describe('A row of the duplicate product that disappears. From find-duplicate-items.'),
  survivorItemId: z
    .string()
    .uuid()
    .describe('A row of the product to keep. From find-duplicate-items.'),
});
type MergeInput = z.infer<typeof mergeInput>;

function rooms(n: number): string {
  return `${n} ${n === 1 ? 'room' : 'rooms'}`;
}

/**
 * A refusal as a sentence the model can act on. "Item not found." means
 * re-ground the ids, the other three pair refusals mean pick differently, and
 * the RPC's own `invalid: …` carries its sentence through the shared map. The
 * one that doesn't is `forbidden: capability` — a bare noun, the way
 * `not found: request` is on the request RPCs — so it gets the sentence the
 * gate would have given had the tool's capability and the DB's not drifted.
 */
function mergeRefusal(err: unknown): unknown {
  if (err instanceof MergeCommandError) {
    return new ToolError(err.notFound ? 'not found' : 'invalid input', err.message);
  }
  if (err instanceof Error && /^forbidden:\s*capability$/i.test(err.message)) {
    return new ToolError('permission denied', 'only owners and managers can merge products');
  }
  return refusalToToolError(err);
}

function groundPair(ctx: ActionContext, ids: MergeInput): Promise<ResolvedMergePair> {
  return resolveMergePair(ctx.sb, ids).catch((err: unknown) => {
    throw mergeRefusal(err);
  });
}

export const mergeDuplicateItems: ActionDefinition<MergeInput, MergeInput> = {
  kind: 'inventory.merge',
  tool: {
    name: 'merge-duplicate-items',
    // The RPC's own gate: role_has_capability(auth.uid(), 'inventory.merge_skus'),
    // seeded to owner and manager (20260713120100). The route carries no role
    // check of its own, so neither does this.
    capability: 'inventory.merge_skus',
    description:
      'Merge a duplicate product into the one to keep, when the same real product ended up recorded twice. Ground BOTH ids with find-duplicate-items first: loserItemId is a row of the product that disappears, survivorItemId a row of the product that stays. This is product-level and workspace-wide — every room’s stock of the losing product is combined into or repointed at the surviving one, carrying its counts, history, prices, recommendations and barcodes — and there is no undo. Refuses a row that still needs identifying, the same row twice, and two rows that are already one product. Owners and managers only. Stages a card the user confirms.',
    inputSchema: mergeInput,
  },
  // The route's own body schema: a stale card is re-checked against exactly what
  // the merge endpoint accepts.
  payloadSchema: inventoryMergeSchema,

  async build(ctx, ids) {
    const pair = await groundPair(ctx, ids);
    // What the write will actually touch. One inventory_items row per product
    // per room (the PM-173 unique index the engine relies on), so the row count
    // IS the number of rooms holding the product.
    const { data, error } = await ctx.sb
      .from('inventory_items')
      .select('canonical_item_id, quantity_on_hand')
      .eq('organization_id', ctx.session.organizationId)
      .in('canonical_item_id', [pair.loserCanonicalId, pair.survivorCanonicalId])
      .is('removed_at', null);
    if (error) throw new Error(error.message);
    const live = data ?? [];
    const loserRooms = live.filter((r) => r.canonical_item_id === pair.loserCanonicalId).length;
    const survivorRooms = live.length - loserRooms;
    // Nothing is lost or created: every unit on either side ends up on the
    // survivor, so the sum is the post-merge total.
    const onHandAfter = live.reduce((sum, r) => sum + r.quantity_on_hand, 0);
    const loser = pair.loser.displayName;
    const survivor = pair.survivor.displayName;
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'inventory.merge',
        display: {
          title: `Merge ${loser} into ${survivor}`,
          rows: [
            { label: 'Merging away', value: `${loser} (in ${rooms(loserRooms)})` },
            { label: 'Keeping', value: `${survivor} (in ${rooms(survivorRooms)})` },
            { label: 'On hand after', value: String(onHandAfter) },
          ],
          consequence: `Merges the products everywhere in the workspace, not just one room — ${loser} is replaced by ${survivor} in every room that holds it (${rooms(loserRooms)}), and its counts, history, prices, recommendations and barcodes move across. There is no undo.`,
        },
        // The picked rows, not the products they resolved to: confirm derives the
        // canonicals again, so a merge that landed in between can't be applied
        // to a product that has since moved.
        payload: { loserItemId: ids.loserItemId, survivorItemId: ids.survivorItemId },
      },
    };
  },

  async confirm(ctx, ids) {
    let result;
    try {
      result = await mergeDuplicateProducts(ctx.sb, ctx.session, ids);
    } catch (err) {
      throw mergeRefusal(err);
    }
    // Every number here comes from the merge's own return value: the card's
    // counts were a forecast, and a concurrent change could have moved them.
    const merged = result.summary.rows_combined + result.summary.rows_repointed;
    return `✓ Merged ${result.loser.displayName} into ${result.survivor.displayName} across ${rooms(merged)} — ${result.survivor.displayName} is now ${result.summary.survivor_total_quantity} on hand.`;
  },
};
