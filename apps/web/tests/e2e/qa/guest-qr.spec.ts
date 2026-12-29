/**
 * Critical flow 6 (PM-354): the room-QR guest flow — a logged-out person scans
 * the shelf code, identifies themselves, and asks the hub for stock (the
 * PR #445 multi-item request basket). Real grant cookie, real request write.
 *
 * Runs in a FRESH browser context (no storageState): a signed-in same-org user
 * skips the name gate, and the guest experience is exactly what we're testing.
 *
 * Seeding: enables the QR token on the QA Pantry (idempotent fixed token on
 * the stable org). Cleanup: deletes the stock_requests rows this run created
 * (matched by the run-unique requester name).
 */
import { test, expect } from '@playwright/test';
import { qaOrgId, qaServiceClient } from '../helpers/qa-org';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

const QR_TOKEN = 'qa-e2e-guest-room-token';
const GUEST_NAME = `QA Guest ${Date.now().toString(36)}`;

test.beforeAll(async () => {
  const sb = qaServiceClient();
  const orgId = await qaOrgId(sb);
  const { error } = await sb
    .from('rooms')
    .update({ qr_token: QR_TOKEN, qr_enabled: true })
    .eq('organization_id', orgId)
    .eq('name', 'QA Pantry');
  if (error) throw new Error(`enabling QR on QA Pantry failed: ${error.message}`);
});

test.afterAll(async () => {
  const sb = qaServiceClient();
  const orgId = await qaOrgId(sb);
  await sb
    .from('stock_requests')
    .delete()
    .eq('organization_id', orgId)
    .eq('requested_by_name', GUEST_NAME);
});

test('guest scans the room code, gives a name, and asks the hub for stock', async ({ browser }) => {
  // browser.newContext() INHERITS the project's use options — including the
  // qa-admin storageState — so a true guest needs it explicitly emptied.
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  try {
    await page.goto(`/r/${QR_TOKEN}`);

    // Name gate: the guest is told which room they're in and identifies themselves.
    await expect(page.getByText(/QA Pantry/).first()).toBeVisible({ timeout: 15_000 });
    await page.getByLabel('Your name').fill(GUEST_NAME);
    await page.getByRole('button', { name: 'Continue' }).click();

    // The choose menu offers all four guest actions.
    await expect(page.getByRole('button', { name: /took stock out/i })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole('button', { name: /add new stock/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /move stock/i })).toBeVisible();

    // Request path (PR #445 basket): pick a catalog item, bump the quantity, ask.
    await page.getByRole('button', { name: /request stock/i }).click();
    const search = page.getByLabel('Search what you can ask for, or type a new item');
    await expect(search).toBeVisible({ timeout: 15_000 });
    await search.fill('QA Gloves');
    await page
      .getByRole('button', { name: /QA Gloves/ })
      .first()
      .click();

    // Basket row appears with a stepper; bump to 2.
    await page.getByLabel('More QA Gloves').click();
    await expect(page.getByLabel('How many QA Gloves')).toHaveValue('2');

    await page.getByRole('button', { name: /^Ask/ }).click();

    // The ask lands: guest gets a confirmation state, not a dead end.
    await expect(page.getByText(/sent|asked|on its way|the hub will/i).first()).toBeVisible({
      timeout: 15_000,
    });
  } finally {
    await context.close();
  }
});
