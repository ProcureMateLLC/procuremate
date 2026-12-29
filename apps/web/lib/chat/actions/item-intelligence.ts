import { z } from 'zod';
import { loadItemIntelligenceV1 } from '@/lib/inventory/item-intelligence-load';
import { itemIntelligenceScopeSchema } from '@/lib/inventory/item-intelligence';
import { describeItemIntelligence } from '@/lib/inventory/item-intelligence-view';
import { pluralizeUnit } from '@/lib/inventory/units';
import { ToolError } from '@/lib/chat/sanitize';
import type { ReadDefinition } from './index';

const inputSchema = z
  .strictObject({
    itemId: z.uuid(),
    window: itemIntelligenceScopeSchema.shape.window.optional(),
  })
  .refine((v) => !v.window || v.window.start < v.window.end, 'Window end must follow start');

export const itemIntelligenceRead: ReadDefinition<z.infer<typeof inputSchema>> = {
  tool: {
    name: 'item-intelligence',
    description:
      'Read the same exact-product stock, verified purchase spend and arrival-aware order timing as the item page, Restock and phone. Ground itemId with search-inventory; ask which exact variant and building if ambiguous. Scope is that item’s exact product and building (all rooms), never an entire cable family or all buildings. Optional window is a half-open purchase-business-date period with explicit timezone; default is the shared last 30 calendar days in UTC. State the returned scope and period. Money is exact original-currency minor-unit strings; never sum currencies, payments and orders or invent quantities. No complete source coverage is claimed. Restricted or unavailable purchase evidence is not zero; relay verification/history/source caveats and next action. Recorded stock is not certified available stock. The plan is advisory, never purchasing authority. Offers and seasonality are not supplied by this read. Read-only.',
    inputSchema,
  },
  async run(ctx, input) {
    const { data: item, error } = await ctx.sb
      .from('inventory_items')
      .select('id, display_name, category, unit')
      .eq('organization_id', ctx.session.organizationId)
      .eq('id', input.itemId)
      .is('removed_at', null)
      .maybeSingle();
    if (error) throw error;
    if (!item)
      throw new ToolError(
        'not found',
        'That item is not available in this workspace. Search for an existing item first.',
      );
    const answer = await loadItemIntelligenceV1(ctx.sb, ctx.session.organizationId, {
      itemId: item.id,
      category: item.category,
      now: new Date(),
      includePurchases: true,
      window: input.window,
    });
    if (!answer)
      return {
        data: {
          status: 'identity_unresolved',
          itemName: item.display_name,
          detail:
            'Verify this item’s exact product and building before combining purchase evidence or giving an order date. Similar names do not establish interchangeable products.',
        },
        resultCount: 0,
      };
    return {
      data: {
        itemName: item.display_name,
        unit: item.unit,
        answer,
        explanation: describeItemIntelligence(answer, (n) => pluralizeUnit(item.unit, n)),
      },
      resultCount: 1,
    };
  },
};
