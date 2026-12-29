/**
 * Foundations smoke (PM-353): proves the qa-admin project's storageState
 * session is real — the app treats us as a signed-in admin of the seeded QA
 * org without any login step in the test.
 */
import { test, expect } from '@playwright/test';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

test('storageState admin session lands on the dashboard, not /login', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/dashboard/);
});

test('admin session reaches the inventory list with the seeded items visible', async ({ page }) => {
  await page.goto('/inventory');
  await expect(page).toHaveURL(/\/inventory/);
  // The default By-room view collapses healthy items into the room summary
  // (only low/critical get a named row) — the List view shows every item.
  // `exact` is load-bearing: Playwright matches accessible names as a
  // case-insensitive SUBSTRING by default, and the toolbar also carries a
  // "Lists" menu button, so a loose name resolves to two elements and fails
  // strict mode. Do not drop it.
  await page.getByRole('button', { name: 'By item', exact: true }).click();
  await expect(page.getByText('QA Gloves').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('QA Paper Towels').first()).toBeVisible();
});
