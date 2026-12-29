import { expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

/** Only consent-page/provider HTTP is synthetic. Native callback + Auth/SQL are real. */
export async function connectLocalClover(page: Page) {
  expect(process.env.QA_CLOVER_FIXTURE).toBe('1');
  const merchantId = `LOCAL-BROWSER-${randomUUID()}`;
  await page.route('https://sandbox.dev.clover.com/oauth/v2/authorize?*', async (route) => {
    const url = new URL(route.request().url()),
      callback = new URL(url.searchParams.get('redirect_uri')!);
    expect(['localhost', '127.0.0.1']).toContain(callback.hostname);
    expect(url.searchParams.get('client_id')).toBe('local-only-clover-client');
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    callback.search = new URLSearchParams({
      state: url.searchParams.get('state')!,
      code: 'local-only-clover-code',
      merchant_id: merchantId,
      client_id: 'local-only-clover-client',
    }).toString();
    await route.fulfill({ status: 302, headers: { location: callback.href }, body: '' });
  });
  const settings = page.waitForResponse(
    (r) => r.url().endsWith('/api/pos/clover') && r.request().method() === 'GET',
  );
  await page.goto('/settings/purchasing');
  expect((await settings).status()).toBe(200);
  const panel = page.locator('#clover-connection'),
    button = panel.getByRole('button', { name: 'Connect Clover', exact: true });
  await expect(button).toBeDisabled();
  await panel.getByRole('checkbox').check();
  const callback = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/pos/clover/callback',
  );
  const connected = page.waitForResponse(
    (r) => r.url().endsWith('/api/pos/clover') && r.request().method() === 'GET',
  );
  await button.click();
  expect((await callback).status()).toBe(303);
  expect((await connected).status()).toBe(200);
  await expect(page).toHaveURL(/clover=connected/);
  await expect(panel.getByRole('heading', { name: `Merchant ${merchantId}` })).toBeVisible();
  const response = await page.request.get('/api/pos/clover');
  expect(response.status()).toBe(200);
  const text = await response.text();
  expect(text).not.toMatch(
    /local-only-clover-access|local-only-clover-refresh|ciphertext|binding_hash/,
  );
  const data = JSON.parse(text) as { data: { connections: { id: string; merchantId: string }[] } };
  const connection = data.data.connections.find((c) => c.merchantId === merchantId);
  expect(connection).toBeDefined();
  return { connectionId: connection!.id, merchantId };
}
