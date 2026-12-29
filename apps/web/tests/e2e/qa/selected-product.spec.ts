import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { QA_ADMIN_EMAIL, QA_PASSWORD } from '../helpers/qa-org';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires the owned disposable database runner');
test('selected variants and confirmed pack units persist through the real inventory API and cart', async ({
  page,
}) => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(['localhost', '127.0.0.1']).toContain(new URL(url).hostname);
  const sb = createClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  expect(
    (await sb.auth.signInWithPassword({ email: QA_ADMIN_EMAIL, password: QA_PASSWORD })).error,
  ).toBeNull();
  const suffix = Date.now().toString(36);
  const blue = `Acme blue USB-C cable 2m ${suffix}`,
    red = `Acme red USB-C cable 3m ${suffix}`;
  const offers = [
    {
      title: blue,
      brand: 'Acme',
      imageUrl: null,
      retailer: 'walmart',
      retailerLabel: 'Walmart',
      packSize: 12,
      packPrice: 24,
      unitPrice: 2,
      shipping: null,
      productUrl: `https://www.walmart.com/ip/blue/12345678?variant=${suffix}`,
    },
    {
      title: red,
      brand: 'Acme',
      imageUrl: null,
      retailer: 'walmart',
      retailerLabel: 'Walmart',
      packSize: null,
      packPrice: 36,
      unitPrice: 36,
      shipping: null,
      productUrl: `https://www.walmart.com/ip/red/12345679?variant=${suffix}`,
    },
  ];
  // Externally sourced store search output is the only double. Tracking, auth, SQL,
  // replay handling and the existing persisted cart are the real application.
  await page.route('**/api/buy/product-search', (route) =>
    route.fulfill({ json: { ok: true, data: { offers, searchedRetailers: 1 } } }),
  );
  await page.goto('/buy?q=cables');
  await page.getByRole('button', { name: 'Search stores for “cables”', exact: true }).click();
  const blueRow = page.locator('.restock-catalogue-row').filter({ hasText: blue });
  await blueRow.getByRole('button', { name: 'Add to cart' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Confirm product and counting units' }),
  ).toContainText(blue);
  await expect(page.getByLabel('Units in one purchase')).toHaveValue('12');
  let saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/inventory') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Confirm product and add' }).click();
  expect((await saved).status()).toBe(201);
  await expect(page.getByRole('dialog', { name: /your order/i })).toContainText(blue);
  await expect(page.getByRole('dialog', { name: /your order/i })).toContainText(
    /1 pack × 12 = 12 units total/,
  );
  await page.keyboard.press('Escape');
  const redRow = page.locator('.restock-catalogue-row').filter({ hasText: red });
  await redRow.getByRole('button', { name: 'Verify pack size before adding' }).click();
  await expect(page.getByLabel('Units in one purchase')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Confirm product and add' })).toBeDisabled();
  await page.getByLabel('Units in one purchase').fill('12');
  saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/inventory') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Confirm product and add' }).click();
  expect((await saved).status()).toBe(201);
  const cart = page.getByRole('dialog', { name: /your order/i });
  await expect(cart).toContainText(blue);
  await expect(cart).toContainText(red);
  const items = await sb
    .from('inventory_items')
    .select('id,display_name,canonical_item_id,quantity_on_hand')
    .in('display_name', [blue, red]);
  expect(items.error).toBeNull();
  expect(items.data).toHaveLength(2);
  expect(new Set(items.data!.map((row) => row.canonical_item_id)).size).toBe(2);
  expect(items.data!.every((row) => row.quantity_on_hand === 0)).toBe(true);
  const first = offers[0]!;
  const retry = await page.request.post('/api/inventory', {
    data: {
      selectedProduct: {
        title: first.title,
        brand: first.brand,
        productUrl: first.productUrl,
        packSize: 12,
        packPrice: 24,
        shipping: null,
        unit: 'each',
        targetItemId: null,
        confirmExisting: false,
      },
    },
  });
  expect(retry.status()).toBe(201);
  expect((await retry.json()).data.id).toBe(
    items.data!.find((row) => row.display_name === blue)!.id,
  );
  await page.reload();
  await page.getByRole('button', { name: 'Open cart' }).click();
  await expect(page.getByRole('dialog', { name: /your order/i })).toContainText(blue);
  await expect(page.getByRole('dialog', { name: /your order/i })).toContainText(red);
  await sb.auth.signOut({ scope: 'local' });
  expect((await page.request.get('/api/buy/sources')).status()).toBe(200);
});
