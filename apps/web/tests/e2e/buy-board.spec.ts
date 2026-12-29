import { test, expect } from '@playwright/test';
import { seedTestOrg, seedCanonical, serviceClient } from './helpers/foundation';

/**
 * Buy board verification — exercises the canonical "one card per product" board
 * and its three states (savings / found / none), canonical de-duplication across
 * locations, and the item-page price-history + savings trend.
 *
 * Each test seeds a fresh throwaway org so the board renders only its own items.
 * We seed DB state directly (the read-model is what changed) and drive the real
 * browser. We never click "Find a price" — that triggers real Tavily/Claude
 * research; we assert the control renders instead.
 */

async function seedItem(
  orgId: string,
  canonicalId: string | null,
  displayName: string,
  extra: Record<string, unknown> = {},
) {
  const sb = serviceClient();
  const { data, error } = await sb
    .from('inventory_items')
    .insert({
      organization_id: orgId,
      canonical_item_id: canonicalId,
      display_name: displayName,
      quantity_on_hand: 5,
      ...extra,
    })
    .select('id')
    .single();
  if (error) throw error;
  if (!data) throw new Error(`seedItem(${displayName}) returned no row`);
  return data.id as string;
}

async function seedVendor(orgId: string, name: string) {
  const sb = serviceClient();
  const { data, error } = await sb
    .from('vendors')
    .insert({ organization_id: orgId, name, in_universe: true })
    .select('id')
    .single();
  if (error) throw error;
  if (!data) throw new Error(`seedVendor(${name}) returned no row`);
  return data.id as string;
}

test.describe('Buy board', () => {
  test('happy path: one savings card per product, deduped across locations', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const canonicalId = await seedCanonical('Gloves');
    const sb = serviceClient();

    // Same canonical product stocked in TWO locations = two inventory rows.
    const itemA = await seedItem(orgId, canonicalId, 'Gloves');
    await seedItem(orgId, canonicalId, 'Gloves');

    const vendorId = await seedVendor(orgId, 'CheaperCo');
    await sb.from('recommendations').insert({
      organization_id: orgId,
      inventory_item_id: itemA,
      suggested_vendor_id: vendorId,
      suggested_unit_price: 9.2,
      suggested_landed_cost: 10.8,
      kind: 'exact_match',
      why: 'cheaper supplier saves money',
      urgency_level: 'high',
      status: 'active',
    });

    await page.goto('/buy');

    // Exactly ONE card for the canonical product, not one per location (Feature 2).
    await expect(page.getByRole('heading', { name: 'Gloves' })).toHaveCount(1);
    // It's the savings card: the suggested vendor + landed price render.
    await expect(page.getByText(/CheaperCo/)).toBeVisible();
    await expect(page.getByText(/\$9\.20/)).toBeVisible();
    // Dedup banner proves both locations collapsed into the single card.
    await expect(page.getByText(/stocked in 2 locations/i)).toBeVisible();
    await page.screenshot({ path: 'test-results/board-savings-dedup.png', fullPage: true });
  });

  test('pricing: a pack item headlines the PACK price, not the per-piece price', async ({
    page,
  }) => {
    const { orgId } = await seedTestOrg(page);
    const canonicalId = await seedCanonical('Nitrile Gloves');
    const sb = serviceClient();

    const itemId = await seedItem(orgId, canonicalId, 'Nitrile Exam Gloves Medium 100 Count');
    const vendorId = await seedVendor(orgId, 'GloveCo');
    // Stored per-piece ($0.10 x 100 = $9.98 box); the card must headline $9.98, not $0.10.
    await sb.from('recommendations').insert({
      organization_id: orgId,
      inventory_item_id: itemId,
      suggested_vendor_id: vendorId,
      current_unit_price: 0.12,
      suggested_unit_price: 0.1,
      suggested_shipping: 0,
      suggested_taxes_fees: 0,
      suggested_landed_cost: 9.98,
      kind: 'exact_match',
      why: 'cheaper box',
      urgency_level: 'low',
      status: 'active',
    });

    await page.goto('/buy');

    // Headline is the pack price the user actually pays.
    await expect(page.getByText(/\$9\.98\s*\/\s*100-pack/i)).toBeVisible();
    // Per-piece is shown as secondary context, not as the headline.
    await expect(page.getByText(/\$0\.10\/ea/i)).toBeVisible();
    // Savings expressed per pack: $0.02/ea x 100 = $2.00/pack.
    await expect(page.getByText(/save \$2\.00\/pack/i)).toBeVisible();
    await page.screenshot({ path: 'test-results/board-pack-price.png', fullPage: true });
  });

  test('edge: found state shows the best price when there is no rec', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const canonicalId = await seedCanonical('Hand Soap');
    const sb = serviceClient();

    const itemId = await seedItem(orgId, canonicalId, 'Hand Soap');
    const vendorId = await seedVendor(orgId, 'SudsMart');
    await sb.from('vendor_prices').insert({
      organization_id: orgId,
      vendor_id: vendorId,
      inventory_item_id: itemId,
      unit_price: 3.49,
      pack_size: 1,
      shipping: 0,
      is_current: true,
      source: 'https://sudsmart.example.com/hand-soap',
    });

    await page.goto('/buy');

    await expect(page.getByRole('heading', { name: 'Hand Soap' })).toBeVisible();
    await expect(page.getByText(/price found/i)).toBeVisible();
    await expect(page.getByText(/SudsMart/)).toBeVisible();
    await expect(page.getByText(/no cheaper option than your current price yet/i)).toBeVisible();
    await expect(page.getByRole('link', { name: /view product/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /find a price/i })).toBeVisible();
    await page.screenshot({ path: 'test-results/board-found.png', fullPage: true });
  });

  test('edge: none state shows "no recommendation yet" for an unresearched item', async ({
    page,
  }) => {
    const { orgId } = await seedTestOrg(page);
    const canonicalId = await seedCanonical('Baby Wipes');
    await seedItem(orgId, canonicalId, 'Baby Wipes');

    await page.goto('/buy');

    await expect(page.getByRole('heading', { name: 'Baby Wipes' })).toBeVisible();
    await expect(page.getByText(/no recommendation yet/i)).toBeVisible();
    await expect(
      page.getByText(/harbor.t found a verified price for this item yet/i),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /find a price/i })).toBeVisible();
    await page.screenshot({ path: 'test-results/board-none.png', fullPage: true });
  });

  test('edge: an estimate-only price (non-http source) does NOT surface as a found price', async ({
    page,
  }) => {
    const { orgId } = await seedTestOrg(page);
    const canonicalId = await seedCanonical('Paper Towels');
    const sb = serviceClient();

    const itemId = await seedItem(orgId, canonicalId, 'Paper Towels');
    const vendorId = await seedVendor(orgId, 'GuessCo');
    // source is a training-data estimate, NOT an http URL → must be ignored (never fabricate).
    await sb.from('vendor_prices').insert({
      organization_id: orgId,
      vendor_id: vendorId,
      inventory_item_id: itemId,
      unit_price: 1.99,
      pack_size: 1,
      shipping: 0,
      is_current: true,
      source: 'estimate from training data',
    });

    await page.goto('/buy');

    await expect(page.getByRole('heading', { name: 'Paper Towels' })).toBeVisible();
    // Falls through to "none" — the unverifiable estimate is not shown as a found price.
    await expect(page.getByText(/no recommendation yet/i)).toBeVisible();
    await expect(page.getByText(/price found/i)).toHaveCount(0);
    await page.screenshot({ path: 'test-results/board-estimate-ignored.png', fullPage: true });
  });

  test('feature 3: item page shows price history + savings trend', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const canonicalId = await seedCanonical('Canned Beans');
    const sb = serviceClient();

    const itemId = await seedItem(orgId, canonicalId, 'Canned Beans', {
      primary_vendor: 'PricyCo',
    });
    const pricy = await seedVendor(orgId, 'PricyCo');
    const cheap = await seedVendor(orgId, 'ThriftCo');

    const day = 86_400_000;
    const now = Date.now();
    // Two vendors, two timestamps each — both verified (http source). PricyCo is
    // the primary (baseline); ThriftCo is cheaper, producing a savings line.
    await sb.from('vendor_prices').insert([
      {
        organization_id: orgId,
        vendor_id: pricy,
        inventory_item_id: itemId,
        unit_price: 1.2,
        pack_size: 1,
        shipping: 0,
        is_current: false,
        // Real engine format: "engine v1: <url>" (not a bare URL) — the page must
        // still extract the link from it.
        source: 'engine v1: https://pricyco.example.com/beans',
        quoted_at: new Date(now - 20 * day).toISOString(),
      },
      {
        organization_id: orgId,
        vendor_id: cheap,
        inventory_item_id: itemId,
        unit_price: 0.85,
        pack_size: 1,
        shipping: 0,
        is_current: true,
        source: 'engine v1: https://thriftco.example.com/beans',
        quoted_at: new Date(now - 2 * day).toISOString(),
      },
    ]);

    await page.goto(`/inventory/${itemId}`);

    await expect(page.getByText(/price history/i)).toBeVisible();
    await expect(page.getByText(/savings over time/i)).toBeVisible();
    await expect(page.getByText(/landed price per vendor over time/i)).toBeVisible();
    // The product/order links must render with the URL EXTRACTED from the
    // "engine v1: <url>" source (not the raw prefixed string).
    await expect(
      page.locator('a[href="https://thriftco.example.com/beans"]').first(),
    ).toBeVisible();
    await expect(page.locator('a[href="https://pricyco.example.com/beans"]').first()).toBeVisible();
    await page.screenshot({ path: 'test-results/item-price-history.png', fullPage: true });
  });
});
