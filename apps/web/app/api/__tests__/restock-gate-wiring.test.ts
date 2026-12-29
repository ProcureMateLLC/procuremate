import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Every API route whose only consumer is the Restock board must enforce the
 * preview gate itself.
 *
 * The page gate at `/buy` only guards navigation: Next.js route handlers don't
 * run layouts and `middleware.ts` skips auth on `/api`, so without a per-route
 * check a gated user's own browser — or the mobile app, or curl with their
 * session cookie — reaches these directly. Two of them spend real money.
 *
 * This asserts the WIRING, which the route suites can't: they mock the guard
 * to pass through so they can test the route, which means deleting the guard
 * call would leave them green. Reading the source is blunt, but it fails loudly
 * for the one regression that matters — a route quietly losing its gate. The
 * guard's own logic is covered in
 * `lib/buy/__tests__/restock-preview-access.test.ts`.
 *
 * Adding a route here is deliberate: gate it only when the Restock board (or the
 * mobile Buy screen) is its ONLY caller. Endpoints shared with Receiving,
 * Requests, Settings, Inventory or Argus must stay open — gating those would
 * withhold features that have nothing to do with Restock.
 */
const GATED_ROUTES = [
  // Spends real money at a retailer on the customer's own account.
  'app/api/ordering/orders/route.ts',
  // Billable Claude + Tavily research that writes the board's recommendations.
  'app/api/buy/research/route.ts',
  'app/api/inventory/[id]/find-prices/route.ts',
  // Choosing watched stores commits the same research, every week (PM-540).
  'app/api/inventory/[id]/watched-stores/route.ts',
  // The withheld half of the product: per-vendor pricing.
  'app/api/inventory/[id]/vendor-offers/route.ts',
  // A listing picked in "Search other stores", saved as the item's price.
  'app/api/inventory/[id]/store-listing/route.ts',
  // Recommendation lifecycle — the board's decision bar and the mobile screen.
  'app/api/recommendations/[id]/accept/route.ts',
  'app/api/recommendations/[id]/dismiss/route.ts',
  'app/api/recommendations/[id]/mark-purchased/route.ts',
  // The handheld's own recommendation doors (accept, dismiss, mark-purchased)
  // all run through this one seam instead of the web routes above, so the gate
  // lives there rather than in three thin route files.
  'lib/mobile/recommendation-command-route.ts',
  // The handheld's Restock (PM-537–PM-541): its own reads of the board, prices
  // and stores, the watched-store write, and checkout — which spends real money.
  'app/api/mobile/buy/shopping/route.ts',
  'app/api/buy/purchases/route.ts',
  'app/api/buy/purchase-history/route.ts',
  'app/api/buy/purchase-review/route.ts',
  'app/api/buy/purchase-review/source/route.ts',
  'app/api/mobile/buy/purchases/route.ts',
  'app/api/mobile/inventory/[id]/buying/route.ts',
  'app/api/mobile/inventory/[id]/offers/route.ts',
  'app/api/mobile/inventory/[id]/watch/route.ts',
  'app/api/mobile/ordering/context/route.ts',
  'app/api/mobile/ordering/orders/route.ts',
];

describe('restock preview gate wiring', () => {
  it.each(GATED_ROUTES)('%s calls requireRestockAccess and returns its refusal', (path) => {
    const src = readFileSync(path, 'utf8');

    expect(src).toContain("from '@/lib/buy/restock-preview-access'");
    expect(src).toContain('await requireRestockAccess()');
    // The call is worthless if the Response is dropped on the floor.
    expect(src).toMatch(
      /const gated = await requireRestockAccess\(\);\s*\n\s*if \(gated\) return gated;/,
    );
  });
});
