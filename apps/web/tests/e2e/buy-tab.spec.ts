import { test, expect } from '@playwright/test';
import { seedTestOrg, seedCanonical, serviceClient } from './helpers/foundation';
import type { Page } from '@playwright/test';

/**
 * Buy Tab golden paths + verdict-card acceptance (spec 04 §9 Phase B):
 * card render per verdict (including price_context = null), expand/collapse,
 * and the card actions (Approve/Review, Dismiss). Snooze lives in Mate chat.
 */

async function seedItem(orgId: string, name: string, qty = 5) {
  const sb = serviceClient();
  const canonicalId = await seedCanonical(name);
  const { data, error } = await sb
    .from('inventory_items')
    .insert({
      organization_id: orgId,
      canonical_item_id: canonicalId,
      display_name: name,
      quantity_on_hand: qty,
    })
    .select('id')
    .single();
  if (error) throw error;
  if (!data) throw new Error(`seedItem(${name}) returned no row`);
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

interface RecOverrides {
  verdict?: string;
  verdict_reason?: string | null;
  price_context?: Record<string, unknown> | null;
  substitute_tier?: string | null;
  urgency_level?: string;
  kind?: string;
  days_until_stockout?: number | null;
  why?: string;
}

async function seedRec(
  orgId: string,
  itemId: string,
  vendorId: string,
  overrides: RecOverrides = {},
) {
  const sb = serviceClient();
  const { data, error } = await sb
    .from('recommendations')
    .insert({
      organization_id: orgId,
      inventory_item_id: itemId,
      suggested_vendor_id: vendorId,
      suggested_unit_price: 9.2,
      suggested_landed_cost: 9.2,
      kind: 'exact_match',
      why: 'cheaper supplier saves money',
      urgency_level: 'high',
      status: 'active',
      verdict: 'BUY_SOON',
      verdict_reason: 'At your reorder point and the price is fair. Buy soon.',
      ...overrides,
    })
    .select('id')
    .single();
  if (error) throw error;
  if (!data) throw new Error('rec seed failed');
  return data.id as string;
}

const GOOD_PC = {
  label: 'GOOD',
  current_landed: 8.5,
  baseline_landed: 9.6,
  delta_pct: -0.114,
  vendor_spread_pct: -0.05,
  sample_size: 9,
  baseline_source: 'history',
};

function cardFor(page: Page, name: string) {
  return page.locator('article.pm-card', { has: page.getByRole('heading', { name }) });
}

test.describe('Buy Tab verdict cards (spec 04 §9 Phase B)', () => {
  test('renders the verdict badge, reason, and price pill per verdict — and no pill when price_context is null', async ({
    page,
  }) => {
    const { orgId } = await seedTestOrg(page);
    const vendorId = await seedVendor(orgId, 'CheaperCo');

    // BUY_NOW (high, not critical → "Buy now" section) with a GOOD price pill.
    const urgentItem = await seedItem(orgId, 'Gloves');
    await seedRec(orgId, urgentItem, vendorId, {
      verdict: 'BUY_NOW',
      verdict_reason: 'Runs out in 3 days, CheaperCo delivers in ~2d. Buy now.',
      price_context: GOOD_PC,
      urgency_level: 'high',
      days_until_stockout: 3,
    });

    // MANUAL_REVIEW with NO price context — card must render without a pill.
    const reviewItem = await seedItem(orgId, 'Bandages');
    await seedRec(orgId, reviewItem, vendorId, {
      verdict: 'MANUAL_REVIEW_REQUIRED',
      verdict_reason: 'Count is in conflict — resolve the discrepancy before ordering.',
      price_context: null,
      urgency_level: 'medium',
    });

    await page.goto('/buy');

    // Verdict badges (spec §8.1).
    const urgentCard = cardFor(page, 'Gloves');
    await expect(urgentCard.getByText('Buy now', { exact: true })).toBeVisible();
    await expect(urgentCard.getByText(/Runs out in 3 days/)).toBeVisible();
    // Price pill: "Good price · 11% below your 90-day avg".
    await expect(urgentCard.getByText(/Good price · 11% below your 90-day avg/)).toBeVisible();

    const reviewCard = cardFor(page, 'Bandages');
    await expect(reviewCard.getByText('Needs review', { exact: true })).toBeVisible();
    await expect(reviewCard.getByText(/Count is in conflict/)).toBeVisible();
    // price_context = null → no pill rendered (spec §8.1 + §9 Phase B).
    await expect(reviewCard.getByText(/price ·/)).toHaveCount(0);
    // MANUAL_REVIEW primary action is Review, not Approve (hard-limit gate).
    await expect(reviewCard.getByRole('button', { name: /^review$/i })).toBeVisible();

    // Feed sections (spec §8.4): high BUY_NOW → "Buy now", review → "Needs attention".
    await expect(page.getByRole('heading', { name: 'Buy now' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Needs attention' })).toBeVisible();

    await page.screenshot({ path: 'test-results/verdict-cards.png', fullPage: true });
  });

  test('expand/collapse: Explain reveals the detail grid, substitute tiers, and vendor compare', async ({
    page,
  }) => {
    const { orgId } = await seedTestOrg(page);
    const vendorId = await seedVendor(orgId, 'EquivCo');
    const itemId = await seedItem(orgId, 'Paper Towels');
    await seedRec(orgId, itemId, vendorId, {
      verdict: 'SUBSTITUTE_RECOMMENDED',
      verdict_reason: "Exact item isn't the best value — an approved equivalent saves money.",
      kind: 'equivalent',
      substitute_tier: 'APPROVED',
      price_context: GOOD_PC,
    });

    await page.goto('/buy');
    const card = cardFor(page, 'Paper Towels');
    await expect(card.getByText('Substitute', { exact: true })).toBeVisible();

    // Collapsed by default: no detail grid.
    await expect(card.getByText('Suggested:')).toHaveCount(0);

    // Expand.
    await card.getByRole('button', { name: /^explain$/i }).click();
    await expect(card.getByText('Suggested:')).toBeVisible();
    await expect(card.getByText('EquivCo')).toBeVisible();
    // Substitute tier legend (spec §8.3) — RISKY is display-only.
    await expect(card.getByText('Substitute options')).toBeVisible();
    await expect(card.getByText('Display-only — never the action')).toBeVisible();
    // Compare-vendors loads lazily (empty state here — no other offers seeded).
    await expect(card.getByText(/no other vendor offers on file/i)).toBeVisible();
    // Baseline math line from price_context.
    await expect(card.getByText(/9 data points, 90d/)).toBeVisible();

    // Collapse.
    await card.getByRole('button', { name: /hide details/i }).click();
    await expect(card.getByText('Suggested:')).toHaveCount(0);
    await page.screenshot({ path: 'test-results/verdict-card-expanded.png', fullPage: true });
  });

  test('7) approve (accept) removes the card from the active list', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const vendorId = await seedVendor(orgId, 'CheaperCo');
    const itemId = await seedItem(orgId, 'Gloves');
    await seedRec(orgId, itemId, vendorId, {
      verdict: 'BUY_SOON',
      verdict_reason: 'At your reorder point. Buy soon.',
    });
    const sb = serviceClient();

    await page.goto('/buy');
    const card = cardFor(page, 'Gloves');
    await expect(card.getByText(/At your reorder point/)).toBeVisible();
    await card.getByRole('button', { name: /^approve$/i }).click();
    await expect(page.getByText(/moved to past orders/i)).toBeVisible();

    const { data: rec } = await sb
      .from('recommendations')
      .select('status')
      .eq('inventory_item_id', itemId)
      .single();
    expect(rec?.status).toBe('accepted');
  });

  // (Removed test 8 "snooze defers the card": the Buy-card Snooze button no longer
  // exists — snooze now runs through Mate chat proposals, not a card button.)

  test('9) change optimization mode persists', async ({ page }) => {
    const { orgId } = await seedTestOrg(page);
    const sb = serviceClient();

    await page.goto('/settings');
    await page.getByLabel(/cheapest/i).check();

    // Reload and re-check
    await page.goto('/settings');
    await expect(page.getByLabel(/cheapest/i)).toBeChecked();

    const { data } = await sb
      .from('org_settings')
      .select('value')
      .eq('organization_id', orgId)
      .eq('key', 'optimization.default_mode')
      .single();
    expect(data?.value).toBe('cheapest');
  });
});
