import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { spendMetricsSchema } from '../../../lib/reports/spend-metrics';
import { QA_ADMIN_EMAIL, QA_PASSWORD } from '../helpers/qa-org';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires the owned disposable backend');

test('changed spend pages require reload and reconcile native imports without mixing snapshots', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(new URL(url).protocol).toBe('http:');
  expect(['localhost', '127.0.0.1']).toContain(new URL(url).hostname);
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
  if (member.error) throw member.error;
  const org = member.data.organization_id;
  const before = await sb
    .from('inventory_changes')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', org);
  expect(before.error).toBeNull();
  const supplier = `snapshot-${randomUUID().slice(0, 8)}`;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/reports/spend');
  const origin = new URL(page.url()).origin;
  async function postPurchases(count: number) {
    const namespace = `snapshot-${randomUUID()}`;
    // Synthetic source records only. Retention, parsing, authorization, posting,
    // deduplication, financial facts and reports use the actual application.
    const retained = await page.request.post('/api/buy/purchase-import', {
      headers: { origin },
      data: {
        format: 'json',
        namespace,
        sourceRights: true,
        ownPersonalization: false,
        content: JSON.stringify(
          Array.from({ length: count }, (_, i) => ({
            id: `${namespace}-${i}`,
            kind: 'purchase',
            date: '2025-02-28',
            supplier,
            currency: 'USD',
            exponent: '2',
            amountMinor: '101',
          })),
        ),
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
    expect(retained.status()).toBe(200);
    const { data: file } = (await retained.json()) as { data: { fileId: string; hash: string } };
    // The fixture represents distinct purchases with equal supplier/date/amount.
    // Explicit operator decisions satisfy the real duplicate-review gate.
    const command = {
      expectedHash: file.hash,
      reviewed: true,
      decisions: Array.from({ length: count }, (_, i) => ({
        recordId: `${namespace}-${i}`,
        distinctPurchase: true,
        linkClaimId: null,
        originalEventId: null,
        paymentTargetId: null,
      })),
    };
    const endpoint = `/api/buy/purchase-import/${file.fileId}`;
    const confirmed = await page.request.post(endpoint, { headers: { origin }, data: command });
    expect(confirmed.status()).toBe(200);
    const receipt = (await confirmed.json()) as { data: { state: string } };
    expect(receipt.data.state).toBe('complete');
    const retry = await page.request.post(endpoint, { headers: { origin }, data: command });
    expect(retry.status()).toBe(200);
    expect(await retry.json()).toEqual(receipt);
  }
  await postPurchases(101);
  const reportPath =
    '/reports/spend?' +
    new URLSearchParams({
      period: 'custom',
      start: '2025-02-01',
      end: '2025-02-28',
      timezone: 'UTC',
      supplier,
    });
  await page.goto(reportPath);
  await page.getByText('Contributing purchase facts (101)', { exact: true }).click();
  await expect(page.getByText('Showing 100 of 101 facts.', { exact: true })).toBeVisible();
  const csvHref = (await page
    .getByRole('link', { name: 'Download purchases (CSV)' })
    .getAttribute('href'))!;
  const jsonUrl = new URL(csvHref, page.url());
  jsonUrl.searchParams.delete('format');
  const initial = await page.request.get(jsonUrl.toString());
  expect(initial.status()).toBe(200);
  const initialBody = (await initial.json()) as { data: unknown };
  const metrics = spendMetricsSchema.parse(initialBody.data);
  expect(metrics.coverage.factCount).toBe(101);
  expect(metrics.next).not.toBeNull();
  expect(metrics.buckets.find((b) => b.dimension === 'total')?.amountMinor).toBe('10201');
  const nextPage = await page.request.get(
    '/api/reports/spend-v1?' +
      new URLSearchParams({
        request: JSON.stringify({ ...metrics.request, cursor: metrics.next }),
      }),
  );
  expect(nextPage.status()).toBe(200);
  const nextBody = (await nextPage.json()) as { data: unknown };
  const later = spendMetricsSchema.parse(nextBody.data);
  expect(later.facts).toHaveLength(1);
  await postPurchases(1);
  const changed = page.waitForResponse(
    (r) => r.url().includes('/api/reports/spend-v1?') && r.request().method() === 'GET',
    { timeout: 75_000 },
  );
  await page.getByRole('button', { name: 'Load more facts', exact: true }).click();
  const conflict = await changed;
  expect(conflict.status()).toBe(409);
  expect(await conflict.json()).toMatchObject({ ok: false, error: { code: 'snapshot_changed' } });
  await expect(page.getByRole('alert').filter({ hasText: 'Spend changed.' })).toHaveText(
    'Spend changed. Reload the report before continuing.',
  );
  await expect(page.getByText('Showing 100 of 101 facts.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load more facts', exact: true })).toHaveCount(0);
  const evidence = await page.request.get(
    '/api/reports/spend-v1/evidence?' +
      new URLSearchParams({
        factId: later.facts[0]!.id,
        scope: JSON.stringify(later.request),
      }),
  );
  expect(evidence.status()).toBe(409);
  expect(await evidence.json()).toMatchObject({
    ok: false,
    error: {
      code: 'snapshot_changed',
      message: 'Spend changed. Reload the report before continuing.',
    },
  });
  await page.getByRole('link', { name: 'Reload report', exact: true }).click();
  await page.getByText('Contributing purchase facts (102)', { exact: true }).click();
  await page.getByRole('button', { name: 'Load more facts', exact: true }).click();
  await expect(page.getByText('Showing 102 of 102 facts.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load more facts', exact: true })).toHaveCount(0);
  const fresh = await page.request.get(jsonUrl.toString());
  expect(fresh.status()).toBe(200);
  const freshBody = (await fresh.json()) as { data: unknown };
  const current = spendMetricsSchema.parse(freshBody.data);
  expect(current.fingerprint).not.toBe(metrics.fingerprint);
  expect(current.coverage.factCount).toBe(102);
  expect(current.buckets.find((b) => b.dimension === 'total')?.amountMinor).toBe('10302');
  expect(current.coverage.sourceCoverage).toBe('unknown');
  const csv = await page.request.get(csvHref);
  expect(csv.status()).toBe(200);
  expect(csv.headers()['x-spend-fact-count']).toBe('102');
  expect(csv.headers()['x-spend-fingerprint']).toBe(current.fingerprint);
  expect((await csv.text()).split(/\r?\n/).filter((line) => line.includes(supplier))).toHaveLength(
    102,
  );
  jsonUrl.searchParams.set(
    'request',
    JSON.stringify({ ...current.request, dateBasis: 'payment_settlement_at' }),
  );
  const cash = await page.request.get(jsonUrl.toString());
  expect(cash.status()).toBe(200);
  expect(await cash.json()).toMatchObject({
    data: { coverage: { factCount: 0 }, facts: [], buckets: [] },
  });
  const after = await sb
    .from('inventory_changes')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', org);
  expect(after.error).toBeNull();
  expect(after.count).toBe(before.count);
  expect(errors).toEqual([]);
});
