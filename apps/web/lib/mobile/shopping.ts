import type { MobileShopping } from '@procuremate/shared-types';
import { buyAgainReason, type BuyAgainLine } from '@/lib/buy/buy-again';
import type { DealsBoard } from '@/lib/buy/deals';

/**
 * The phone's Buy landing (PM-541): "Buy again" and "Deals", from the SAME
 * builders the web Buy page renders (`buildBuyAgain`, `buildDealsBoard`). Pure.
 *
 * A deal on something not stocked has no item to open on the phone yet, so it is
 * left out, and a group left empty goes with it.
 */
export function buildMobileShopping(input: {
  buyAgain: readonly BuyAgainLine[];
  deals: DealsBoard;
}): MobileShopping {
  return {
    // Installed strict clients cannot represent unknown/non-USD/per-pack prices.
    // Keep their wire shape; never substitute zero or claim another unit is each.
    buyAgain: input.buyAgain.flatMap((line) =>
      line.hidden || line.unitPrice === null
        ? []
        : [
            {
              inventoryItemId: line.inventoryItemId,
              productName: line.displayName,
              vendorName: line.vendorName,
              reason: buyAgainReason(line),
              unitPrice: line.unitPrice,
            },
          ],
    ),
    deals: input.deals.groups.flatMap((group) => {
      const items = group.items.flatMap((item) =>
        item.card === null
          ? []
          : [
              {
                inventoryItemId: item.card.card.itemId,
                productName: item.displayName,
                reason: item.reason,
                currentPrice: item.currentPrice,
                priceDateLabel: item.priceDateLabel,
              },
            ],
      );
      return items.length === 0 ? [] : [{ title: group.title, blurb: group.blurb, items }];
    }),
  };
}
