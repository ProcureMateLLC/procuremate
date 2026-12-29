import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { QA_ADMIN_EMAIL, QA_PASSWORD } from '../helpers/qa-org';
import { openSavedReviews } from '../helpers/purchase-review';
import { completeInvoiceSource } from '../../fixtures/invoice-documents';
import { normalizeInvoiceDocument } from '../../../lib/invoices/invoice-document';
import { reconcileInvoice } from '../../../lib/claude/invoice-reconcile';
import { nextSpendDay } from '../../../lib/reports/spend-scope';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires owned disposable Supabase');

test('confirmed exact purchases enter Buy Again only after explicit permission and disappear on withdrawal', async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
  const main = page.getByRole('main');
  // This journey deliberately withholds scripts during reload. Prevent only
  // worker registration in this fresh browser context so cached scripts cannot
  // bypass that interception. Playwright's context-wide serviceWorkers:block
  // injects code into the sandboxed source PDF and throws a SecurityError.
  // Worker script requests belong to the context, not the page. A page-level
  // route can let registration succeed and the worker then bypasses script holds.
  let workerRegistrationsBlocked = 0;
  await context.route('**/sw.js', (route) => {
    workerRegistrationsBlocked += 1;
    return route.abort('blockedbyclient');
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(new URL(url).protocol).toBe('http:');
  expect(['127.0.0.1', 'localhost']).toContain(new URL(url).hostname);
  const sb = createClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const login = await sb.auth.signInWithPassword({ email: QA_ADMIN_EMAIL, password: QA_PASSWORD });
  expect(login.error).toBeNull();
  const member = await sb
    .from('users')
    .select('organization_id')
    .eq('id', login.data.user!.id)
    .single();
  expect(member.error).toBeNull();
  const org = member.data!.organization_id;
  await page.goto('/reports/spend');
  const origin = new URL(page.url()).origin;
  const itemName = `Repeat exact product ${randomUUID().slice(0, 8)}`;
  const createdItem = await page.request.post('/api/inventory', {
    headers: { origin },
    data: { display_name: itemName, unit: 'each', quantity_on_hand: 30 },
  });
  expect(createdItem.status()).toBe(201);
  const created = (await createdItem.json()) as { data: { id: string } };
  const items = await sb
    .from('inventory_items')
    .select('id,canonical_item_id,display_name,quantity_on_hand,unit')
    .eq('organization_id', org)
    .eq('id', created.data.id);
  expect(items.error).toBeNull();
  expect(items.data).toHaveLength(1);
  const item = items.data![0]!;
  const id = randomUUID(),
    supplier = `Native repeat ${id.slice(0, 8)}`,
    path = `org/${org}/repeat-${id}.pdf`;
  // Only extraction evidence is synthetic. Auth, Storage, review, permission,
  // exact-product mapping, profile, preferences and reports use the real app/SQL.
  const source = completeInvoiceSource();
  source.vendor_name = supplier;
  source.invoice_date = new Date().toISOString().slice(0, 10);
  source.invoice_number = id;
  source.amounts = { subtotal: '24.00', gross: '24.00', paid_amount: null, balance_due: null };
  source.lines = [
    {
      ...source.lines[0]!,
      description: item.display_name,
      quantity: '2',
      unit: 'pack',
      unit_price: '12.00',
      amount: '24.00',
    },
  ];
  const normalized = normalizeInvoiceDocument(source);
  const document = { ...normalized, trust: reconcileInvoice(normalized) };
  expect(
    (
      await sb.storage
        .from('invoices')
        .upload(path, Buffer.from(`%PDF-synthetic-${id}`), { contentType: 'application/pdf' })
    ).error,
  ).toBeNull();

  expect(
    (
      await page.request.post('/api/buy/purchase-review', {
        headers: { origin },
        data: {
          action: 'create',
          id,
          requestId: randomUUID(),
          revision: 0,
          sourcePath: path,
          document,
        },
      })
    ).status(),
  ).toBe(200);
  async function open(state: string) {
    await openSavedReviews(page, (entry) => entry.supplier === supplier && entry.state === state);
    await page.getByRole('button', { name: new RegExp(`${supplier}.*${state}`) }).click();
  }
  async function history() {
    const response = await sb.rpc('load_repeat_purchases_v1', {
      p_org: org,
      p_request: {
        start: '0001-01-01',
        end: nextSpendDay(source.invoice_date!),
        timezone: 'UTC',
        dateBasis: 'purchase_business_date',
        amountBasis: 'gross',
        currencyMode: 'group_original',
        pageSize: 1,
        cursor: null,
        filters: {
          roomIds: null,
          buildingIds: null,
          productIds: null,
          supplier,
          category: null,
          buyerId: null,
          buyerScope: 'all',
          currency: null,
        },
      },
    });
    expect(response.error).toBeNull();
    return response.data as { facts: Json[] };
  }
  await open('pending');
  // Retained QA inventory can exceed the first product page. Use the same
  // authenticated exact-product search available to a purchaser.
  await main.getByLabel('Find an exact inventory product', { exact: true }).fill(item.display_name);
  const productSearch = page.waitForResponse((response) => {
    const target = new URL(response.url());
    return (
      target.pathname === '/api/buy/purchase-review' &&
      target.searchParams.get('id') === id &&
      target.searchParams.get('query') === item.display_name &&
      response.request().method() === 'GET'
    );
  });
  await main.getByRole('button', { name: 'Find product', exact: true }).click();
  const searched = await productSearch;
  expect(searched.status()).toBe(200);
  expect(await searched.json()).toMatchObject({
    ok: true,
    data: { products: expect.arrayContaining([expect.objectContaining({ id: item.id })]) },
  });
  await page
    .getByRole('combobox', { name: 'Exact inventory product', exact: true })
    .selectOption(item.id);
  await main.getByLabel('Counting units per purchase unit', { exact: true }).fill('12');
  await main.getByLabel('Divided by', { exact: true }).fill('1');
  await expect(
    main.getByText('2 pack → 24 each. No stock is added.', { exact: true }),
  ).toBeVisible();
  await main.getByLabel(/I checked this purchase/).check();
  const confirmation = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/buy/purchase-review') &&
      response.request().method() === 'POST' &&
      (response.request().postDataJSON() as { action?: string }).action === 'confirm',
  );
  await page.getByRole('button', { name: 'Confirm purchase', exact: true }).click();
  const confirmed = await confirmation;
  expect(confirmed.status()).toBe(200);
  expect(await confirmed.json()).toMatchObject({ ok: true, data: { state: 'confirmed' } });
  await expect(
    main.getByText('Purchase confirmed. Stock and payment have not changed.', { exact: true }),
  ).toBeVisible();
  const consent = page.getByRole('checkbox', { name: /Use this evidence for my organization/ });
  await expect(consent).not.toBeChecked();
  expect((await history()).facts).toEqual([]);
  const grantResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/buy/purchase-review') && response.request().method() === 'POST',
  );
  await consent.click();
  const grant = await grantResponse;
  expect(grant.status()).toBe(200);
  const originalGrant = grant.request().postDataJSON() as Json;
  await expect(consent).toBeChecked();
  const stale = await page.request.post('/api/buy/purchase-review', {
    headers: { origin },
    data: {
      action: 'personalization',
      id,
      requestId: randomUUID(),
      enabled: false,
      expectedEnabled: false,
    },
  });
  expect(stale.status()).toBe(409);
  expect(await stale.json()).toMatchObject({
    ok: false,
    error: {
      code: 'conflict',
      message: 'Recommendation permission changed; reload the review',
    },
  });
  const current = await sb.rpc('load_invoice_capture_v2', { p_id: id });
  expect(current.error).toBeNull();
  expect(current.data).toMatchObject({ draft: { personalization: { enabled: true } } });
  expect((await history()).facts).toEqual([
    expect.objectContaining({ productId: item.canonical_item_id, quantity: '24', buyerId: null }),
  ]);
  await page.getByRole('link', { name: 'Restock', exact: true }).click();
  await main.getByRole('button', { name: 'Show items', exact: true }).click();
  await main.getByRole('option', { name: /^Buy again/ }).click();
  await page.waitForURL((current) => current.searchParams.get('filter') === 'again');
  const row = main.locator('.restock-again-row').filter({ hasText: item.display_name });
  await expect(row).toContainText('24 each');
  await expect(row).toContainText('USD 24.00 recorded total');
  async function savePreference(button: string, preference: 'pinned' | 'hidden' | 'normal') {
    const response = page.waitForResponse(
      (value) =>
        value.url().endsWith('/api/buy/repeat-preference') && value.request().method() === 'POST',
    );
    await row.getByRole('button', { name: button, exact: true }).click();
    const saved = await response;
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toEqual({
      ok: true,
      data: { productId: item.canonical_item_id, preference },
    });
  }
  await savePreference('Pin', 'pinned');
  await expect(row.getByRole('button', { name: 'Unpin', exact: true })).toBeVisible();
  await page.reload();
  await expect(row).toContainText('Pinned');
  await savePreference('Hide', 'hidden');
  await expect(row).toHaveCount(0);
  // Development intentionally does not auto-register. Exercise this fixture's
  // actual interception explicitly in both production and development.
  expect(
    await page.evaluate(async () => {
      try {
        await navigator.serviceWorker.register('/sw.js');
        return 'registered';
      } catch {
        return 'blocked';
      }
    }),
  ).toBe('blocked');
  await expect.poll(() => workerRegistrationsBlocked).toBeGreaterThan(0);
  expect(await page.evaluate(() => navigator.serviceWorker.controller === null)).toBe(true);
  let releaseScripts!: () => void;
  const scriptsReady = new Promise<void>((resolve) => {
    releaseScripts = resolve;
  });
  let scriptHeld = false;
  // The retained hidden preference must remain usable after a real reload even
  // when JavaScript arrives later than the server-rendered controls.
  await page.route('**/_next/static/**', async (route) => {
    if (route.request().resourceType() === 'script') {
      scriptHeld = true;
      await scriptsReady;
    }
    await route.continue();
  });
  await page.reload({ waitUntil: 'commit' });
  try {
    await expect.poll(() => scriptHeld).toBe(true);
    await expect(main.getByLabel('Show items')).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Manage hidden', exact: true })).toBeDisabled();
    await expect(main.getByLabel('Purchase history scope')).toBeDisabled();
  } finally {
    releaseScripts();
  }
  await expect(row).toHaveCount(0);
  await page.getByRole('button', { name: 'Manage hidden', exact: true }).click();
  await savePreference('Restore', 'normal');
  await page.getByRole('button', { name: 'Show purchases', exact: true }).click();
  await expect(row).toContainText(item.display_name);
  await main.getByLabel('Purchase history scope').selectOption('buyer');
  await page.waitForURL((current) => current.searchParams.get('repeat') === 'mine');
  await expect(row).toHaveCount(0);
  await main.getByLabel('Purchase history scope').selectOption('team');
  await page.waitForURL((current) => current.searchParams.get('repeat') === 'team');
  await expect(row).toContainText(item.display_name);
  await page.goto('/reports/spend');
  await open('confirmed');
  await expect(consent).toBeChecked();
  const withdrawal = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/buy/purchase-review') && response.request().method() === 'POST',
  );
  await consent.click();
  const withdrawn = await withdrawal;
  expect(withdrawn.status()).toBe(200);
  expect(await withdrawn.json()).toMatchObject({
    ok: true,
    data: { personalization: { enabled: false } },
  });
  await expect(
    main.getByText('Recommendation permission withdrawn. Financial records are preserved.', {
      exact: true,
    }),
  ).toBeVisible();
  const replay = await page.request.post('/api/buy/purchase-review', {
    headers: { origin },
    data: originalGrant,
  });
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({
    ok: true,
    data: { personalization: { enabled: false } },
  });
  expect((await history()).facts).toEqual([]);
  await page.getByRole('link', { name: 'Restock', exact: true }).click();
  await main.getByRole('button', { name: 'Show items', exact: true }).click();
  await main.getByRole('option', { name: /^Buy again/ }).click();
  await page.waitForURL((current) => current.searchParams.get('filter') === 'again');
  await expect(row).toHaveCount(0);
  await page.goto(`/reports/spend?supplier=${encodeURIComponent(supplier)}`);
  await expect(
    page.getByRole('region', { name: 'Captured spend in this scope', exact: true }),
  ).toContainText('USD 24.00');
  const evidence = await sb
    .from('purchase_facts_v1')
    .select('measure_kind,amount_minor,buyer_user_id')
    .eq('organization_id', org)
    .eq('vendor_name', supplier);
  expect(evidence.error).toBeNull();
  expect(evidence.data).toEqual([
    expect.objectContaining({
      measure_kind: 'verified_purchase',
      amount_minor: '2400',
      buyer_user_id: null,
    }),
  ]);
  const stock = await sb
    .from('inventory_items')
    .select('quantity_on_hand')
    .eq('id', item.id)
    .single();
  expect(stock.error).toBeNull();
  expect(stock.data!.quantity_on_hand).toBe(item.quantity_on_hand);
  expect(errors).toEqual([]);
});
