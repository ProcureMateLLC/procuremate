import { test, expect } from '@playwright/test';
import { randomUUID, createHmac } from 'node:crypto';
test.skip(
  process.env.QA_REQUIRE_LOCAL !== '1' || process.env.QA_SQUARE_FIXTURE !== '1',
  'Owned local Auth/database and explicit Square HTTP fixture required',
);
test('Square native consent, callback, capture, signed event, review and revocation persist through real routes', async ({
  page,
}) => {
  const merchantId = `LOCAL-SQUARE-${randomUUID()}`;
  await page.route('https://connect.squareupsandbox.com/oauth2/authorize?*', async (route) => {
    const u = new URL(route.request().url()),
      callback = new URL(u.searchParams.get('redirect_uri')!);
    expect(['localhost', '127.0.0.1']).toContain(callback.hostname);
    expect(u.searchParams.get('scope')).toBe(
      'ORDERS_READ PAYMENTS_READ ITEMS_READ INVENTORY_READ MERCHANT_PROFILE_READ',
    );
    callback.search = new URLSearchParams({
      state: u.searchParams.get('state')!,
      code: merchantId,
    }).toString();
    await route.fulfill({ status: 302, headers: { location: callback.href }, body: '' });
  });
  const settings = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/pos/square' &&
      response.request().method() === 'GET',
  );
  await page.goto('/settings/purchasing');
  expect((await settings).status()).toBe(200);
  const panel = page.locator('#square-connection');
  const connect = panel.getByRole('button', { name: 'Connect Square', exact: true });
  await expect(connect).toBeDisabled();
  await panel.getByLabel('Square location IDs').fill('LOCATION1');
  await panel.getByRole('checkbox').check();
  const callback = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/pos/square/callback' &&
      response.request().method() === 'GET',
  );
  await connect.click();
  expect((await callback).status()).toBe(303);
  await expect(page).toHaveURL(/square=connected/);
  const merchant = panel
    .locator('article')
    .filter({ has: page.getByRole('heading', { name: `Merchant ${merchantId}` }) });
  await expect(merchant).toBeVisible();
  const res = await page.request.get('/api/pos/square');
  expect(res.status()).toBe(200);
  const raw = await res.text();
  expect(raw).not.toMatch(/local-square-access|local-square-refresh|ciphertext|binding_hash/);
  const data = JSON.parse(raw) as { data: { connections: { id: string; merchantId: string }[] } };
  const id = data.data.connections.find((c) => c.merchantId === merchantId)!.id;
  const capture = async () => {
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(`/api/pos/square/${id}`) && r.request().method() === 'POST',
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
  await capture();
  await capture(); // Refund page and authoritative refund.
  await capture(); // Empty physical-return page.
  await capture();
  await capture(); // Catalog and authoritative count with unknown units.
  const event = JSON.stringify({
    merchant_id: merchantId,
    event_id: 'BROWSER-EVENT',
    type: 'order.updated',
    created_at: new Date().toISOString(),
    data: {
      type: 'order_updated',
      id: 'ORDER1',
      object: { order_updated: { order_id: 'ORDER1', location_id: 'LOCATION1' } },
    },
  });
  const signature = createHmac('sha256', 'local-only-square-signature')
    .update('https://square-fixture.example.test/api/pos/square/events')
    .update(event)
    .digest('base64');
  const headers = {
    'Content-Type': 'application/json',
    'x-square-hmacsha256-signature': signature,
  };
  expect(
    (
      await page.request.post('/api/pos/square/events', {
        data: event,
        headers: { ...headers, 'x-square-hmacsha256-signature': 'forged' },
      })
    ).status(),
  ).toBe(401);
  expect(
    (await page.request.post('/api/pos/square/events', { data: event, headers })).status(),
  ).toBe(200);
  expect(
    (await page.request.post('/api/pos/square/events', { data: event, headers })).status(),
  ).toBe(200);
  await capture();
  await page.reload();
  const observations = page.locator(`details[data-source-id="${id}"]`);
  await expect(observations.getByText('Local Square bottles', { exact: true })).toBeVisible();
  await expect(
    observations.locator('summary').filter({ hasText: 'Financial refund · square' }),
  ).toBeVisible();
  await expect(observations.filter({ hasText: 'UNKNOWN-PACK' })).toContainText('12 (unit unknown)');
  await merchant.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(merchant.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  await merchant.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(merchant.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await merchant.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(merchant).toContainText('disconnected');
  await expect(merchant.getByRole('button', { name: 'Retry capture' })).toHaveCount(0);
  expect(
    (
      await page.request.post(`/api/pos/square/${id}`, {
        data: { action: 'retry' },
        headers: { Origin: new URL(page.url()).origin },
      })
    ).status(),
  ).toBe(409);
});
