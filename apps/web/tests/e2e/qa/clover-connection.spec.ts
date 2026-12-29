import { test, expect } from '@playwright/test';
import { connectLocalClover } from '../helpers/clover';

test.skip(
  process.env.QA_REQUIRE_LOCAL !== '1' || process.env.QA_CLOVER_FIXTURE !== '1',
  'Owned local database and explicit Clover HTTP double required',
);
test('native Clover callback, capture, review and disconnect use real authorization and persistence', async ({
  page,
}) => {
  const connected = await connectLocalClover(page);
  const panel = page.locator('#clover-connection'),
    merchant = panel
      .locator('article')
      .filter({ has: page.getByRole('heading', { name: `Merchant ${connected.merchantId}` }) });
  const capture = async () => {
    const saved = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/api/pos/clover/${connected.connectionId}`) &&
        r.request().method() === 'POST',
    );
    await merchant.getByRole('button', { name: 'Retry capture', exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(
      merchant.getByRole('button', { name: 'Retry capture', exact: true }),
    ).toBeEnabled();
  };
  await capture();
  await expect(merchant).toContainText('1 pending');
  await capture();
  await expect(merchant).toContainText('0 pending');
  await capture(); // Refund page.
  await expect(merchant).toContainText('1 pending');
  await capture(); // Authoritative refund; no physical return inferred.
  await capture(); // Catalog page.
  await expect(merchant).toContainText('1 pending');
  await capture(); // Authoritative count; unknown unit remains unresolved.
  await expect(merchant).toContainText('0 pending');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'POS observations' })).toBeVisible();
  const observations = page.locator(`details[data-source-id="${connected.connectionId}"]`);
  await expect(observations.getByText('Local Clover bottles', { exact: true })).toBeVisible();
  await expect(observations.getByText('Local Clover unknown pack', { exact: true })).toBeVisible();
  await expect(
    observations.locator('summary').filter({ hasText: 'Financial refund · clover' }),
  ).toBeVisible();
  await expect(observations.filter({ hasText: 'Local Clover unknown pack' })).toContainText(
    '12 (unit unknown)',
  );
  await merchant.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(merchant.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  await merchant.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(merchant.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await merchant.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(merchant).toContainText('Provider revocation still needs verification');
  await expect(merchant.getByRole('button', { name: 'Retry capture' })).toHaveCount(0);
  const replay = await page.request.post(`/api/pos/clover/${connected.connectionId}`, {
    data: { action: 'retry' },
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(replay.status()).toBe(409);
});
