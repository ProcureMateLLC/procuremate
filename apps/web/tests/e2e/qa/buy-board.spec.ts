/**
 * Critical flow 5 (PM-354): the Restock (Shop) board answers "what should I buy?"
 * for the seeded QA org — real engine, real data, no stubs.
 *
 * The seed guarantees QA Paper Towels sits below its par (3 on hand vs 6), so the
 * Shop board must surface it as a card carrying its on-hand/par context —
 * derived from the ONE reorder engine. Assertions target behavior (the item and
 * its par context appear), never exact counts, since other runs may nudge them.
 */
import { test, expect } from '@playwright/test';
import { openRestock } from '../helpers/restock';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

test('below-par seeded item appears on the Shop tab with par context', async ({ page }) => {
  await openRestock(page);

  // Shop (default) + Move + Orders. These are links that swap the page via
  // ?tab=, inside a <nav> — not a tablist, because nothing here is a tabpanel.
  // Move was dropped by the v4 rebuild (#457) and has been restored: without it
  // the board can only ever tell you to buy, never to rebalance stock the
  // building already holds.
  const tabs = page.getByRole('navigation', { name: 'Restock views' });
  await expect(tabs.getByRole('link', { name: /^Shop/ })).toBeVisible();
  await expect(tabs.getByRole('link', { name: /^Move/ })).toBeVisible();
  await expect(tabs.getByRole('link', { name: /Orders/ })).toBeVisible();

  // The below-par item is on the board with its stock/par context line — engine
  // output surfaced, not a bare product list. PM-485 split that context into two
  // sibling spans ("N units to restock" beside "N on hand"), so it is asserted as
  // two locators: the old single-element /on hand.*par/ could no longer match,
  // and matching only one of them would let the shortfall go missing unnoticed.
  await expect(page.getByText('QA Paper Towels').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/\d+ units to restock/i).first()).toBeVisible();
  await expect(page.getByText(/\d+ on hand/i).first()).toBeVisible();
});

test('Shop and Orders tabs render without errors', async ({ page }) => {
  await openRestock(page);
  await page.goto('/buy?tab=orders');
  await expect(page.getByRole('heading', { name: 'Restock', exact: true })).toBeVisible();
});
