/**
 * `check-in-delivery`: the Argus tool for POST /api/receiving/check-in, one line
 * at a time. Build grounds the item by name — an awaiting-receipt delivery
 * first, because checking in what was ordered is the common case and is what
 * reconciles the order, else an existing item — and stages the quantity as the
 * card's one editable number. Confirm calls `stockDelivery` with exactly the
 * arguments the route passes, so stock lands in the Receiving room to be
 * placed. `list-deliveries`, the read that grounds it, lives here too.
 */
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadReceivingData, type DeliveryToCheckIn } from '@/lib/receiving/deliveries-load';
import { stockDelivery } from '@/lib/receiving/stock-delivery-load';
import { searchInventoryFuzzy } from '@/lib/inventory/fuzzy-search';
import { ToolError } from '@/lib/chat/sanitize';
import type { ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

type DeliveryRow = Pick<DeliveryToCheckIn, 'recId' | 'inventoryItemId' | 'name' | 'expectedQty'>;

/** What is waiting to be checked in — the Receiving page's own list, trimmed to what the model needs. */
export async function listDeliveries(
  sb: SupabaseClient,
  organizationId: string,
): Promise<{ deliveries: DeliveryRow[] }> {
  const { deliveries } = await loadReceivingData(sb, organizationId);
  return {
    deliveries: deliveries.map(({ recId, inventoryItemId, name, expectedQty }) => ({
      recId,
      inventoryItemId,
      name,
      expectedQty,
    })),
  };
}

export const listDeliveriesRead: ReadDefinition<Record<string, never>> = {
  tool: {
    name: 'list-deliveries',
    description:
      "What is waiting to be checked in: the awaiting-receipt deliveries (recId, inventoryItemId, name, expectedQty). Use for 'what deliveries are pending', 'what's waiting to be checked in', and to ground check-in-delivery.",
    inputSchema: z.object({}),
  },
  async run(ctx) {
    const data = await listDeliveries(ctx.sb, ctx.session.organizationId);
    return { data, resultCount: data.deliveries.length };
  },
};

const input = z.object({
  // Trimmed before min(1): an all-whitespace name would otherwise become an
  // empty needle that "contains"-matches the first pending delivery.
  item: z
    .string()
    .trim()
    .min(1)
    .describe('The item as the user named it; matched against pending deliveries, then inventory.'),
  quantity: z.number().int().positive().describe('Whole units that arrived.'),
});

const payload = z.object({
  inventoryItemId: z.string().uuid(),
  recommendationId: z.string().uuid().optional(),
  quantity: z.number().int().positive(),
});

export const receivingCheckIn: ActionDefinition<z.infer<typeof input>, z.infer<typeof payload>> = {
  kind: 'receiving.check-in',
  tool: {
    name: 'check-in-delivery',
    adminOnly: true,
    description:
      'Check a delivery in: record that N units of an item arrived. Grounds the item by name against the awaiting-receipt deliveries first (list-deliveries), then existing inventory. Stock lands in the Receiving room to be placed. Owners and managers only. Stages a card the user confirms.',
    inputSchema: input,
  },
  payloadSchema: payload,

  async build(ctx, { item, quantity }) {
    const orgId = ctx.session.organizationId;
    const needle = item.toLowerCase();
    const { deliveries } = await loadReceivingData(ctx.sb, orgId);
    const delivery = deliveries.find((d) => d.name.toLowerCase().includes(needle));

    let name: string;
    let stocked: z.infer<typeof payload>;
    const rows: { label: string; value: string }[] = [];
    if (delivery) {
      name = delivery.name;
      stocked = {
        inventoryItemId: delivery.inventoryItemId,
        recommendationId: delivery.recId,
        quantity,
      };
      // The quantity is the card's editable number, so it is not repeated as a row.
      rows.push({ label: 'Item', value: name });
      if (delivery.expectedQty !== null) {
        rows.push({ label: 'Expected', value: String(delivery.expectedQty) });
      }
    } else {
      const { items } = await searchInventoryFuzzy(ctx.sb, orgId, item, { limit: 1 });
      const hit = items[0];
      if (!hit) {
        throw new ToolError(
          'not found',
          `No item or pending delivery named "${item}" — ask the user which item, or add it first.`,
        );
      }
      name = hit.display_name;
      stocked = { inventoryItemId: hit.id, quantity };
      rows.push({ label: 'Item', value: name });
    }

    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'receiving.check-in',
        display: {
          title: `Check in ${name}`,
          rows,
          consequence: 'Lands in the Receiving room to be placed.',
        },
        payload: stocked,
        numbers: [{ key: 'quantity', label: 'Quantity received', value: quantity, min: 1 }],
      },
    };
  },

  async confirm(ctx, { inventoryItemId, recommendationId, quantity }) {
    const orgId = ctx.session.organizationId;
    // The name is read fresh, org-scoped, rather than carried in the payload:
    // the receipt then reflects the item as it is now, and an item id that is
    // not this org's stops here, before any write.
    const { data, error } = await ctx.sb
      .from('inventory_items')
      .select('display_name')
      .eq('organization_id', orgId)
      .eq('id', inventoryItemId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw new ToolError('not found', 'that item is no longer in inventory');

    try {
      await stockDelivery(ctx.sb, {
        organizationId: orgId,
        vertical: ctx.session.vertical,
        lines: [
          {
            mode: 'existing',
            inventory_item_id: inventoryItemId,
            ...(recommendationId ? { recommendation_id: recommendationId } : {}),
            quantity,
            unit_price: null,
          },
        ],
        proof: { kind: 'user_confirmed', ref_id: null },
        invoiceId: null,
        stageAllInReceiving: true,
      });
    } catch (err) {
      // `conflict: …` once the delivery was checked in elsewhere, `invalid: …`
      // when the line no longer fits — the receipt must say so, or a retry
      // would stock the item twice.
      throw refusalToToolError(err);
    }
    return `✓ Checked in ${quantity} × ${data.display_name} into Receiving.`;
  },
};
