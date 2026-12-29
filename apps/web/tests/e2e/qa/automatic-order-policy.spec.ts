import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { QA_ADMIN_EMAIL, QA_PASSWORD, QA_STAFF_EMAIL } from '../helpers/qa-org';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires the owned disposable backend');

test('native policy saves, versions consent and pauses without configuring order execution', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(new URL(url).protocol).toBe('http:');
  expect(['127.0.0.1', 'localhost']).toContain(new URL(url).hostname);
  expect(process.env.ZINC_API_KEY).toBeUndefined();
  expect(process.env.ZINC_WEBHOOK_SECRET).toBeUndefined();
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
  const org = member.data.organization_id;
  const name = `Policy fixture ${randomUUID().slice(0, 8)}`;
  // This account row is synthetic external-boundary input, scoped to the newly
  // owned local backend. No Zinc key, account creation or order call is used.
  const fixtureRef = `synthetic-policy-${testInfo.testId}`;
  async function seedConnection() {
    const existing = await service
      .from('retailer_connections')
      .select('id,external_ref')
      .eq('organization_id', org)
      .eq('provider', 'zinc')
      .eq('retailer', 'amazon')
      .maybeSingle();
    if (existing.error) throw existing.error;
    if (existing.data) {
      // A retry may reuse only this exact test's synthetic row, never replace
      // another test/account or mask a persisted policy-state failure.
      expect(existing.data.external_ref).toBe(fixtureRef);
      return existing.data.id;
    }
    const inserted = await service
      .from('retailer_connections')
      .insert({
        organization_id: org,
        provider: 'zinc',
        retailer: 'amazon',
        status: 'active',
        external_ref: fixtureRef,
      })
      .select('id')
      .single();
    if (inserted.error) throw inserted.error;
    return inserted.data.id;
  }
  const connection = { data: { id: await seedConnection() } };
  expect(await seedConnection()).toBe(connection.data.id);
  const building = await service
    .from('locations')
    .insert({
      organization_id: org,
      name,
      address_line1: '1 Synthetic St',
      city: 'Test',
      state: 'NY',
      postal_code: '10001',
      phone: '5555555555',
    })
    .select('id')
    .single();
  if (building.error) throw building.error;
  const room = await sb.rpc('create_room', { p_name: name, p_location_id: building.data.id });
  if (room.error) throw room.error;
  const product = await service
    .from('canonical_items')
    .insert({
      canonical_name: name,
      vertical: 'other',
      category: 'other',
    })
    .select('id')
    .single();
  if (product.error) throw product.error;
  const item = await sb.rpc('create_inventory_item', {
    p_canonical_item_id: product.data.id,
    p_display_name: name,
    p_initial_quantity: 0,
    p_source: 'manual',
    p_room_id: room.data,
  });
  if (item.error) throw item.error;
  expect(
    (await sb.rpc('update_inventory_metadata', { p_item: item.data, p_unit: 'bottle' })).error,
  ).toBeNull();
  const before = await sb
    .from('inventory_changes')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', org);
  expect(before.error).toBeNull();
  const ordersBefore = await service
    .from('retailer_orders')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', org);
  expect(ordersBefore.error).toBeNull();

  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let releaseScripts!: () => void;
  const scriptsReady = new Promise<void>((resolve) => {
    releaseScripts = resolve;
  });
  await page.route('**/_next/static/**', async (route) => {
    if (route.request().resourceType() === 'script') await scriptsReady;
    await route.continue();
  });
  await page.goto('/settings/purchasing', { waitUntil: 'commit' });
  const panel = page.getByRole('region', { name: 'Automatic ordering policy' });
  try {
    // Real server-rendered controls must not accept a click before their
    // client code arrives. This recreates CI's slow initial hydration.
    await expect(panel.getByRole('button', { name: 'Set limits' })).toBeDisabled();
  } finally {
    releaseScripts();
  }
  await expect(panel).toContainText('Orders from this policy are not running yet.');
  await expect(panel.getByText('Off', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Set limits' }).click();
  // Existing account metadata must remain available even when dispatch is off.
  await expect(panel.getByRole('option', { name: 'amazon', exact: true })).toHaveCount(1);
  const limits = [
    ['Currency code', 'USD'],
    ['Currency decimal places (USD: 2)', '2'],
    ['Maximum per order, in currency units', '30'],
    ['Shared period limit, in currency units', '100'],
    ['Budget time zone (for example America/New_York)', 'America/New_York'],
    ['Maximum orders per period', '3'],
    ['Minimum seconds between orders', '3600'],
    ['Maximum age of stock evidence, seconds', '3600'],
    ['Maximum age of price evidence, seconds', '300'],
    ['Maximum age of permission checks, seconds', '60'],
    ['Maximum age of budget checks, seconds', '30'],
  ] as const;
  for (const [label, value] of limits) {
    await expect(panel.getByLabel(label, { exact: true })).toHaveValue('');
    await panel.getByLabel(label, { exact: true }).fill(value);
  }
  await panel.getByLabel(/^Reset at local midnight/).selectOption('calendar_month');
  await panel.getByLabel('Exact item and stock room').selectOption(item.data);
  await panel.getByLabel('Exact variant / SKU').fill('500ml-fixture');
  await panel.getByLabel('Reorder at or below (bottle)').fill('5');
  await panel.getByLabel('Target (bottle)').fill('15');
  await panel.getByLabel('Maximum packs per order').fill('2');
  await panel.getByLabel('Allowed seller IDs, separated by commas').fill('fixture-seller');
  await panel.getByLabel(/^Condition/).selectOption('new');
  // Regression: the execution configuration gate previously hid this existing
  // authorized account and made the otherwise native policy impossible to save.
  await expect(panel.getByRole('option', { name: 'amazon', exact: true })).toHaveCount(1);
  await panel.getByLabel('Pay using store account').selectOption(connection.data.id);
  async function click(name: string) {
    const response = page.waitForResponse(
      (r) => r.url().endsWith('/api/ordering/policy') && r.request().method() === 'POST',
    );
    await panel.getByRole('button', { name, exact: true }).click();
    expect((await response).status()).toBe(200);
  }
  await click('Save limits and turn off');
  await expect(panel).toContainText('Off · version 1');
  await page.reload();
  await expect(panel).toContainText('Off · version 1');
  await expect(panel).toContainText('Pay with amazon');
  await expect(panel).not.toContainText('account needing verification');
  await panel.getByLabel('Policy mode').selectOption('automatic');
  const consent = panel.getByRole('checkbox');
  await expect(consent).not.toBeChecked();
  await expect(panel.getByRole('button', { name: 'Enable policy' })).toBeDisabled();
  await consent.check();
  await click('Enable policy');
  await expect(panel).toContainText('Automatic policy enabled · version 2');
  await page.reload();
  await expect(panel).toContainText('Automatic policy enabled · version 2');

  const origin = new URL(page.url()).origin;
  const stale = await page.request.post('/api/ordering/policy', {
    timeout: 10_000,
    headers: { Origin: origin },
    data: { action: 'pause', expectedRevision: 1 },
  });
  expect(stale.status()).toBe(409);
  const injected = await page.request.post('/api/ordering/policy', {
    headers: { Origin: origin },
    data: { action: 'pause', expectedRevision: 2, source: 'email' },
  });
  expect(injected.status()).toBe(422);
  const foreignOrigin = await page.request.post('/api/ordering/policy', {
    headers: { Origin: 'https://untrusted.invalid' },
    data: { action: 'pause', expectedRevision: 2 },
  });
  expect(foreignOrigin.status()).toBe(403);
  const staff = createClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, options);
  expect(
    (await staff.auth.signInWithPassword({ email: QA_STAFF_EMAIL, password: QA_PASSWORD })).error,
  ).toBeNull();
  const privateRead = await staff
    .from('automatic_order_policies')
    .select('*')
    .eq('organization_id', org);
  expect(privateRead.error).toBeNull();
  expect(privateRead.data).toEqual([]);
  expect(
    (
      await staff.rpc('mutate_automatic_policy_v1', {
        p_expected_revision: 2,
        p_command: { action: 'pause' },
      })
    ).error?.code,
  ).toBe('42501');
  expect(
    (
      await service.rpc('mutate_automatic_policy_v1', {
        p_expected_revision: 2,
        p_command: { action: 'pause' },
      })
    ).error?.code,
  ).toBe('42501');

  await panel.getByRole('button', { name: 'Edit policy', exact: true }).click();
  await panel.getByLabel('Maximum per order, in currency units').fill('25');
  await click('Save limits and turn off');
  await expect(panel).toContainText('Off · version 3');
  await panel.getByLabel('Policy mode').selectOption('recommend');
  await expect(panel.getByRole('checkbox')).not.toBeChecked();
  await panel.getByRole('checkbox').check();
  await click('Enable policy');
  await expect(panel).toContainText('Recommend · version 4');
  await click('Pause policy');
  await page.reload();
  await expect(panel).toContainText('Off · version 5');
  // Competing authorized requests reach the actual SQL transaction. A lost
  // response or retry cannot create several current policy approvals.
  const competing = await Promise.all(
    Array.from({ length: 8 }, () =>
      sb
        .rpc('mutate_automatic_policy_v1', {
          p_expected_revision: 5,
          p_command: { action: 'enable', mode: 'recommend', consent: true },
        })
        .abortSignal(AbortSignal.timeout(10_000)),
    ),
  );
  expect(competing.filter((r) => !r.error)).toHaveLength(1);
  expect(competing.filter((r) => r.error?.code === 'PT409')).toHaveLength(7);
  await page.reload();
  await expect(panel).toContainText('Recommend · version 6');
  await click('Pause policy');
  await page.reload();
  await expect(panel).toContainText('Off · version 7');
  const persisted = await sb
    .from('automatic_order_policies')
    .select('*')
    .eq('organization_id', org)
    .single();
  expect(persisted.error).toBeNull();
  expect(persisted.data).toMatchObject({
    mode: 'off',
    revision: 7,
    authorized_by: null,
    authorized_at: null,
    config: {
      perOrderLimitMinor: '2500',
      periodLimitMinor: '10000',
      rules: [{ inventoryItemId: item.data, payerConnectionId: connection.data.id }],
    },
  });
  const audit = await service
    .from('audit_log')
    .select('id')
    .eq('organization_id', org)
    .eq('target_type', 'automatic_order_policy');
  expect(audit.error).toBeNull();
  expect(audit.data).toHaveLength(7);
  const after = await sb
    .from('inventory_changes')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', org);
  expect(after.error).toBeNull();
  expect(after.count).toBe(before.count);
  const ordersAfter = await service
    .from('retailer_orders')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', org);
  expect(ordersAfter.error).toBeNull();
  expect(ordersAfter.count).toBe(ordersBefore.count);
  expect(errors).toEqual([]);
  await staff.auth.signOut({ scope: 'local' });
  await sb.auth.signOut({ scope: 'local' });
  // API-client cleanup must preserve the separately authenticated browser.
  expect((await page.request.get('/api/buy/sources')).status()).toBe(200);
});
