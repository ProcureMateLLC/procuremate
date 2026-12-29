import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { connectLocalClover } from '../helpers/clover';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { QA_ADMIN_EMAIL, QA_PASSWORD } from '../helpers/qa-org';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires the owned disposable backend');
test('operator mapping, shadow activation and distinct removal use real stock persistence', async ({
  page,
}) => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(['127.0.0.1', 'localhost']).toContain(new URL(url).hostname);
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const sb = createClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, options);
  const service = createClient<Database>(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, options);
  const login = await sb.auth.signInWithPassword({ email: QA_ADMIN_EMAIL, password: QA_PASSWORD });
  expect(login.error).toBeNull();
  const member = await sb
    .from('users')
    .select('organization_id')
    .eq('id', login.data.user!.id)
    .single();
  if (member.error) throw member.error;
  const name = `Authority bottles ${randomUUID().slice(0, 8)}`;
  const product = await service
    .from('canonical_items')
    .insert({ canonical_name: name, vertical: 'other', category: 'other' })
    .select('id')
    .single();
  if (product.error) throw product.error;
  const item = await sb.rpc('create_inventory_item', {
    p_canonical_item_id: product.data.id,
    p_display_name: name,
    p_initial_quantity: 0,
    p_source: 'manual',
  });
  if (item.error || !item.data) throw item.error;
  expect(
    (await sb.rpc('update_inventory_metadata', { p_item: item.data, p_unit: 'bottle' })).error,
  ).toBeNull();
  const authorized = await connectLocalClover(page);
  const connection = { data: authorized.connectionId };
  await page.goto('/settings/purchasing');
  const panel = page.getByRole('region', { name: 'Stock reconciliation' });
  await panel.getByLabel('POS connection').selectOption(connection.data);
  await panel.getByLabel('Stock product').selectOption(item.data);
  await panel.getByLabel('POS catalog ID').fill('BOTTLE');
  await panel.getByLabel('Exact variant key').fill('500ML');
  await panel.getByLabel('POS counting unit').fill('bottle');
  await panel.getByLabel('Number of POS units').fill('1');
  await panel.getByLabel('Equivalent stock units (bottle)').fill('1');
  await panel
    .getByLabel('Verification evidence')
    .fill('Exact bottle label and whole stock pool verified');
  async function click(name: string) {
    const saved = page.waitForResponse(
      (r) => r.url().endsWith('/api/inventory/authority') && r.request().method() === 'POST',
    );
    await panel.getByRole('button', { name, exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(
      panel.getByRole('button', { name: 'Confirm full count and activate' }),
    ).toBeEnabled();
  }
  await click('Save verified mapping');
  await expect(panel).toContainText('Verified mapping: BOTTLE / 500ML');
  await click('Keep in shadow mode');
  await expect(panel).toContainText('Current stock: 0 bottle');
  await panel.getByLabel('Complete count or distinct removal quantity').fill('30');
  await panel.getByLabel('Observed at (your local time)').fill('2026-10-20T00:00');
  await panel.getByLabel('Provider cutoff / watermark').fill('approved-local-cutoff');
  await click('Confirm full count and activate');
  await expect(panel).toContainText('Current stock: 30 bottle');
  const leased = await service.rpc('source_worker_lease_v1', {
    p_connection: connection.data,
    p_provider: 'clover',
  });
  if (leased.error) throw leased.error;
  const lease = leased.data as { token: string; checkpointVersion: number };
  const snapshot = {
    version: 'pos-shadow-v1',
    objectId: 'BROWSER25',
    kind: 'sale',
    state: 'active',
    revision: { id: '1', sequence: '1' },
    occurredAt: '2026-10-21T00:00:00Z',
    businessDate: '2026-10-21',
    transformVersion: 'browser-synthetic-v1',
    amount: null,
    eligibility: {
      ownAnalytics: true,
      ownPersonalization: false,
      crossOrg: false,
      modelTraining: false,
    },
    lines: [
      {
        id: 'line1',
        catalogItemId: 'BOTTLE',
        variantKey: '500ML',
        label: 'Bottle',
        quantity: '25',
        unit: 'bottle',
        unsupported: null,
        mapping: null,
        authority: null,
      },
    ],
  };
  const accepted = await service.rpc('source_accept_page_v1', {
    p_connection: connection.data,
    p_token: lease.token,
    p_version: lease.checkpointVersion,
    p_next: { cursor: '1' },
    p_objects: [
      {
        objectId: 'sale:BROWSER25',
        revision: '1',
        deliveryId: 'browser-delivery',
        effectiveAt: snapshot.occurredAt,
        payload: snapshot,
      },
    ],
  });
  if (accepted.error) throw accepted.error;
  const intake = (accepted.data as { intakeIds: string[] }).intakeIds[0]!;
  expect(
    (await service.rpc('source_claim_v1', { p_connection: connection.data, p_token: lease.token }))
      .error,
  ).toBeNull();
  for (let replay = 0; replay < 2; replay++)
    expect(
      (
        await service.rpc('commit_pos_source_v1', {
          p_connection: connection.data,
          p_token: lease.token,
          p_intake: intake,
        })
      ).error,
    ).toBeNull();
  await page.reload();
  await panel.getByLabel('POS connection').selectOption(connection.data);
  await panel.getByLabel('Stock product').selectOption(item.data);
  await expect(panel).toContainText('Current stock: 5 bottle');
  await expect(panel.getByRole('button', { name: 'Record distinct stock loss' })).toBeDisabled();
  await panel.getByLabel('Complete count or distinct removal quantity').fill('2');
  await panel.getByLabel('Observed at (your local time)').fill('2026-10-22T00:00');
  await panel
    .getByLabel('Verification evidence')
    .fill('Two broken bottles witnessed separately from sales');
  await panel.getByRole('checkbox').check();
  await click('Record distinct stock loss');
  await expect(panel).toContainText('Current stock: 3 bottle');
  await click('Pause stock effects');
  await expect(panel).toContainText('Authority: paused');
  await page.reload();
  await panel.getByLabel('POS connection').selectOption(connection.data);
  await panel.getByLabel('Stock product').selectOption(item.data);
  await expect(panel).toContainText('Current stock: 3 bottle');
  await expect(panel).toContainText('Authority: paused');
  expect(
    (
      await service.rpc('source_worker_release_v1', {
        p_connection: connection.data,
        p_token: lease.token,
      })
    ).error,
  ).toBeNull();
  const upstreamProduct = await service
    .from('canonical_items')
    .insert({ canonical_name: `Upstream ${randomUUID()}`, vertical: 'other', category: 'other' })
    .select('id')
    .single();
  if (upstreamProduct.error) throw upstreamProduct.error;
  const upstream = await sb.rpc('create_inventory_item', {
    p_canonical_item_id: upstreamProduct.data.id,
    p_display_name: 'Upstream receipt bottles',
    p_initial_quantity: 0,
    p_source: 'manual',
  });
  if (upstream.error || !upstream.data) throw upstream.error;
  expect(
    (await sb.rpc('update_inventory_metadata', { p_item: upstream.data, p_unit: 'bottle' })).error,
  ).toBeNull();
  expect(
    (
      await sb.rpc('set_pos_product_mapping_v1', {
        p_input: {
          connectionId: connection.data,
          itemId: upstream.data,
          catalogId: 'COUNT',
          variantKey: '500ML',
          fromUnit: 'bottle',
          numerator: '1',
          denominator: '1',
          evidence: 'Verified separate upstream bottle pool',
        },
      })
    ).error,
  ).toBeNull();
  const vendor = await service
    .from('vendors')
    .insert({
      organization_id: member.data.organization_id,
      name: `Local receipt fixture ${randomUUID()}`,
    })
    .select('id')
    .single();
  if (vendor.error) throw vendor.error;
  const delivery = await service
    .from('recommendations')
    .insert({
      organization_id: member.data.organization_id,
      inventory_item_id: upstream.data,
      suggested_vendor_id: vendor.data.id,
      suggested_unit_price: 1,
      suggested_landed_cost: 1,
      kind: 'exact_match',
      why: 'Owned physical receipt fixture',
      status: 'awaiting_receipt',
      expected_qty: 24,
    })
    .select('id')
    .single();
  if (delivery.error) throw delivery.error;
  await page.reload();
  await panel.getByLabel('POS connection').selectOption(connection.data);
  await panel.getByLabel('Stock product').selectOption(upstream.data);
  await panel
    .getByLabel('Stock authority', { exact: true })
    .selectOption('upstream_count_reconciled');
  await panel.getByLabel('Complete count or distinct removal quantity').fill('24');
  await panel.getByLabel('Observed at (your local time)').fill('2026-10-24T00:00');
  await panel.getByLabel('Provider cutoff / watermark').fill('upstream-count-24');
  await panel
    .getByLabel('Verification evidence')
    .fill('All 24 bottles counted including this delivered case');
  await click('Confirm full count and activate');
  await panel.getByLabel('Pending delivery').selectOption(delivery.data.id);
  await panel.getByLabel('Actually received units').fill('12');
  await panel.getByLabel('Observed at (your local time)').fill('2026-10-25T00:00');
  await panel.getByLabel('Provider cutoff / watermark').fill('upstream-count-includes-receipt');
  await expect(
    panel.getByRole('button', { name: 'Reconcile receipt with full count' }),
  ).toBeDisabled();
  await panel.getByLabel('The complete count above includes this physical delivery.').check();
  await click('Reconcile receipt with full count');
  await expect(panel).toContainText('Current stock: 24 bottle');
  await expect(panel.getByLabel('Pending delivery')).toHaveCount(0);
  const received = await sb
    .from('recommendations')
    .select('received_qty,status')
    .eq('id', delivery.data.id)
    .single();
  expect(received.error).toBeNull();
  expect(received.data).toEqual({ received_qty: 12, status: 'received' });
  await page.reload();
  await panel.getByLabel('POS connection').selectOption(connection.data);
  await panel.getByLabel('Stock product').selectOption(upstream.data);
  await expect(panel).toContainText('Current stock: 24 bottle');
  await page.goto(`/inventory/${item.data}`);
  await expect(
    page.getByText('Verify the count before planning', { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Review stock reconciliation', exact: true }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Review stock reconciliation', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/purchasing#stock-authority-title$/);
  await expect(panel).toBeVisible();
  // The real Usage page shares the retained POS definition with item/reorder
  // readers: sale 25 plus independent waste 2, not another 25 from the ledger.
  await page.goto('/reports/usage');
  await expect(page.getByRole('heading', { name: 'Usage & consumption' })).toBeVisible();
  const usageRow = page.locator('.rep-vrow').filter({ hasText: name }).first();
  await expect(usageRow.locator('.rep-vrow-val')).toHaveText('27');
  await expect(
    page.getByText('Observed use only; coverage or timing is insufficient for a reliable rate.'),
  ).toBeVisible();
  await sb.auth.signOut({ scope: 'local' });
  expect((await page.request.get('/api/buy/sources')).status()).toBe(200);
});
