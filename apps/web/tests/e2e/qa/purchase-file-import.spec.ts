import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { QA_ADMIN_EMAIL, QA_PASSWORD } from '../helpers/qa-org';
import type { SourceHealth } from '../../../lib/sources/processing';

// Financial persistence/replay tests are confined to the runner-owned local DB.
// No provider, parser, source store, authentication or financial RPC is mocked.
test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires the owned disposable Supabase runner');
test('a crash after file acceptance resumes preparation from the stored original', async ({
  page,
}) => {
  const main = page.getByRole('main');
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(['127.0.0.1', 'localhost']).toContain(new URL(url).hostname);
  const sb = createClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const login = await sb.auth.signInWithPassword({ email: QA_ADMIN_EMAIL, password: QA_PASSWORD });
  expect(login.error).toBeNull();
  const run = `recovery-${Date.now().toString(36)}`;
  const content = JSON.stringify([
    {
      id: run,
      kind: 'purchase',
      date: '2025-02-28',
      supplier: run,
      currency: 'USD',
      exponent: '2',
      amountMinor: '4321',
    },
  ]);
  const retained = await sb.rpc('retain_purchase_file_v1', {
    p_input: {
      format: 'json',
      content,
      namespace: run,
      sourceRights: true,
      ownPersonalization: false,
      mapping: {
        id: 'id',
        kind: 'kind',
        date: 'date',
        supplier: 'supplier',
        currency: 'currency',
        exponent: 'exponent',
        amountMinor: 'amountMinor',
        reference: null,
        description: null,
        category: null,
        relatedRecordId: null,
      },
    },
  });
  expect(retained.error).toBeNull();
  const { connectionId } = retained.data as { connectionId: string };
  expect(connectionId).toMatch(/^[a-f0-9-]{36}$/);
  // React can retain hidden streamed segments outside the active app shell.
  const source = page.getByRole('main').locator(`[data-source-id="${connectionId}"]`);
  // The client disappears after durable acceptance, before invoking the parser.
  // No fixture edits, privileged grants or fake processing receipt are used.
  await page.goto('/reports/spend');
  await expect(source.getByText(/Oldest capture waiting since/)).toBeVisible();
  await expect(source.getByText(/Provider delivery time is not measured/)).toBeVisible();
  await main.getByText('Saved file reviews', { exact: true }).click();
  const row = page.getByRole('listitem').filter({ hasText: run });
  await expect(row).toContainText('pending');
  const prepared = page.waitForResponse(
    (response) =>
      response.url().includes('/api/buy/purchase-import/') &&
      response.request().method() === 'POST',
  );
  await row.getByRole('button', { name: 'Open saved review' }).click();
  expect((await prepared).status()).toBe(200);
  await expect(page.getByRole('region', { name: 'File preview results' })).toContainText('4321');
  await page.reload();
  await expect(source.getByText(/Earliest measured review waiting since/)).toBeVisible();
  await expect(source.getByText(/Oldest capture waiting since/)).toHaveCount(0);
  await main.getByText('Saved file reviews', { exact: true }).click();
  await row.getByRole('button', { name: 'Open saved review' }).click();
  await expect(page.getByRole('region', { name: 'File preview results' })).toContainText('4321');
  const confirmation = page.waitForResponse(
    (response) =>
      response.url().includes('/api/buy/purchase-import/') &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Confirm financial records' }).click();
  expect((await confirmation).status()).toBe(200);
  await expect(main.getByText('Financial records saved.', { exact: false })).toBeVisible();
  await page.reload();
  await expect(source.getByText(/Earliest measured review waiting since/)).toHaveCount(0);
  const health = await page.request.get('/api/buy/sources');
  expect(health.status()).toBe(200);
  const envelope = (await health.json()) as { ok: boolean; data: SourceHealth };
  expect(envelope.ok).toBe(true);
  expect(envelope.data.find((entry) => entry.id === connectionId)).toMatchObject({
    id: connectionId,
    provider: 'file',
    pending: 0,
    review: 0,
    failed: 0,
    timing: {
      version: 'source-health-timing-v1',
      latestCompletedAt: expect.any(String),
      intakeToReadyMs: expect.any(Number),
      reviewToCompleteMs: expect.any(Number),
      unmeasuredReview: 0,
    },
  });
});
test('native file review posts once, preserves payment unknown, and reconciles reports and CSV', async ({
  page,
}) => {
  const main = page.getByRole('main');
  const run = Date.now().toString(36),
    supplier = `qa repair ${run}`;
  const date = new Date().toISOString().slice(0, 10);
  const csv = `id,kind,date,supplier,currency,exponent,amountMinor,reference\nbill-${run},purchase,${date},${supplier},USD,2,1234,invoice-${run}\nsale-${run},customer_sale,${date},${supplier},USD,2,999,not-spend`;
  await page.goto('/reports/spend');
  await expect(
    page.getByRole('heading', { name: 'Import a purchase or payment file' }),
  ).toBeVisible();
  await page
    .getByRole('main')
    .getByLabel('Purchase or payment file', { exact: true })
    .setInputFiles({ name: 'purchases.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  const preview = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/buy/purchase-import/preview') &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Preview records' }).click();
  expect((await preview).status()).toBe(200);
  await expect(page.getByRole('region', { name: 'File preview results' })).toContainText(
    '2 source rows · 1 financial records · 0 repeated rows · 1 excluded rows',
  );
  await expect(page.getByRole('button', { name: 'Save for review' })).toBeDisabled();
  await main.getByLabel('Source name for stable record IDs').fill(`qa-${run}`);
  await main.getByLabel(/I have permission to retain this file/).check();
  const retain = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/buy/purchase-import') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save for review' }).click();
  const saved = await retain;
  expect(saved.status()).toBe(200);
  const envelope = (await saved.json()) as { data: { fileId: string; hash: string } };
  const { fileId, hash } = envelope.data;
  await expect(page.getByRole('button', { name: 'Confirm financial records' })).toBeVisible();
  // A real page reload must recover the retained review without another upload.
  await page.reload();
  await main.getByText('Saved file reviews', { exact: true }).click();
  const row = page.getByRole('listitem').filter({ hasText: `qa-${run}` });
  const reopened = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/buy/purchase-import/${fileId}`) &&
      response.request().method() === 'GET',
  );
  await row.getByRole('button', { name: 'Open saved review' }).click();
  expect((await reopened).status()).toBe(200);
  await expect(main.getByText('Original file retained.', { exact: false })).toBeVisible();
  const confirmation = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/buy/purchase-import/${fileId}`) &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Confirm financial records' }).click();
  expect((await confirmation).status()).toBe(200);
  await expect(main.getByText('Financial records saved.', { exact: false })).toBeVisible();
  const body = { expectedHash: hash, reviewed: true, decisions: [] };
  // Eight lost-response/retry contenders use real authenticated HTTP + SQL locks.
  const receipts = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const response = await page.request.post(`/api/buy/purchase-import/${fileId}`, {
        data: body,
        headers: { origin: new URL(page.url()).origin },
      });
      expect(response.status()).toBe(200);
      return (await response.json()) as { data: { state: string; receipts: unknown[] } };
    }),
  );
  for (const receipt of receipts) expect(receipt.data).toEqual(receipts[0]!.data);
  expect(receipts[0]!.data.state).toBe('complete');
  await page.reload();
  await expect(
    main.getByText('Captured spend from verified purchases', { exact: false }),
  ).toBeVisible();
  const csvLink = page.getByRole('link', { name: 'Download purchases (CSV)' });
  const csvResponse = await page.request.get((await csvLink.getAttribute('href'))!);
  expect(csvResponse.status()).toBe(200);
  const exported = await csvResponse.text();
  const lines = exported.split(/\r?\n/).filter((line) => line.includes(supplier));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('1234');
  expect(exported).not.toContain('not-spend');
  // The native report's independent cash view must contain no payment for this invoice.
  const reportURL = new URL((await csvLink.getAttribute('href'))!, page.url());
  const request = JSON.parse(reportURL.searchParams.get('request')!) as Record<string, unknown>;
  reportURL.searchParams.delete('format');
  reportURL.searchParams.set(
    'request',
    JSON.stringify({ ...request, dateBasis: 'payment_settlement_at' }),
  );
  const cash = await page.request.get(reportURL.toString());
  expect(cash.status()).toBe(200);
  expect(await cash.text()).not.toContain(supplier);
});
