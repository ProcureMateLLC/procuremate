import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { COHORT_POLICY } from '../../../lib/buy/cohort';
import { QA_ADMIN_EMAIL, QA_PASSWORD, QA_STAFF_EMAIL } from '../helpers/qa-org';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires owned disposable Supabase');

test('native owner permission survives retries and a stale tab cannot undo withdrawal', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  expect(new URL(url).protocol).toBe('http:');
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
  const org = member.data.organization_id;
  async function effects() {
    const results = await Promise.all([
      sb
        .from('purchase_facts_v1')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', org),
      sb
        .from('spend_events')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', org),
      sb
        .from('inventory_changes')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', org),
      service
        .from('retailer_orders')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', org),
    ]);
    results.forEach((result) => expect(result.error).toBeNull());
    return results.map((result) => result.count);
  }
  const before = await effects();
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
  const panel = page.getByRole('region', { name: 'Industry suggestions', exact: true });
  try {
    await expect(panel.getByRole('checkbox')).toBeDisabled();
    await expect(panel.getByRole('button', { name: 'Save permission' })).toBeDisabled();
  } finally {
    releaseScripts();
  }
  const origin = new URL(page.url()).origin;
  const endpoint = '/api/buy/cohort-consent';
  const initial = await page.request.get(endpoint);
  expect(initial.status()).toBe(200);
  expect(await initial.json()).toMatchObject({
    ok: true,
    data: { consent: { organizationId: org, optedIn: false, revision: 0 } },
  });
  await expect(panel).toContainText('Permission: Off');
  await expect(panel.getByRole('checkbox')).not.toBeChecked();
  // Both tabs load the same real revision. No internal API, Auth, SQL or
  // aggregation interface is mocked, and no behavioral serving is activated.
  const staleTab = await page.context().newPage();
  staleTab.on('pageerror', (error) => errors.push(error.message));
  await staleTab.goto('/settings/purchasing');
  const stalePanel = staleTab.getByRole('region', { name: 'Industry suggestions', exact: true });
  await stalePanel.getByRole('checkbox').check();
  async function change(actor: Page, name: string, status = 200) {
    const response = actor.waitForResponse(
      (value) => value.url().endsWith(endpoint) && value.request().method() === 'POST',
    );
    await actor
      .getByRole('region', { name: 'Industry suggestions', exact: true })
      .getByRole('button', { name, exact: true })
      .click();
    const result = await response;
    expect(result.status()).toBe(status);
    return result.json() as Promise<unknown>;
  }
  await panel.getByRole('checkbox').check();
  expect(await change(page, 'Save permission')).toMatchObject({
    data: { consent: { optedIn: true, revision: 1 } },
  });
  await expect(panel).toContainText('Industry suggestions remain off');
  const optIn = {
    action: 'opt_in',
    expectedRevision: 0,
    policyVersion: COHORT_POLICY,
    consent: true,
  };
  const competing = await Promise.all(
    Array.from({ length: 8 }, () =>
      sb
        .rpc('mutate_procurement_cohort_consent_v1', { p_command: optIn })
        .abortSignal(AbortSignal.timeout(10_000)),
    ),
  );
  for (const result of competing) {
    expect(result.error).toBeNull();
    expect(result.data).toMatchObject({ organizationId: org, optedIn: true, revision: 1 });
  }
  expect(await change(page, 'Withdraw permission')).toMatchObject({
    data: { consent: { optedIn: false, revision: 2 } },
  });
  expect(await change(staleTab, 'Save permission', 409)).toMatchObject({
    ok: false,
    error: { code: 'consent_changed' },
  });
  await expect(stalePanel).toContainText('Consent changed. Reload settings');
  const stored = await sb
    .from('procurement_cohort_opt_ins')
    .select('organization_id,opted_in,revision')
    .eq('organization_id', org)
    .single();
  expect(stored.error).toBeNull();
  expect(stored.data).toEqual({ organization_id: org, opted_in: false, revision: 2 });
  const directStale = await sb
    .rpc('mutate_procurement_cohort_consent_v1', { p_command: optIn })
    .abortSignal(AbortSignal.timeout(10_000));
  expect(directStale.status).toBe(409);
  expect(directStale.error?.code).toBe('PT409');

  // Actual HTTP/SQL permissions remain mandatory even with a direct client or
  // privileged worker. Supplying a different tenant cannot redirect consent.
  expect(
    (
      await page.request.post(endpoint, {
        headers: { origin: 'https://foreign.invalid' },
        data: optIn,
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await page.request.post(endpoint, {
        headers: { origin },
        data: { ...optIn, organizationId: randomUUID() },
      })
    ).status(),
  ).toBe(422);
  const staff = createClient<Database>(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, options);
  const staffLogin = await staff.auth.signInWithPassword({
    email: QA_STAFF_EMAIL,
    password: QA_PASSWORD,
  });
  expect(staffLogin.error).toBeNull();
  const privateRead = await staff
    .from('procurement_cohort_opt_ins')
    .select('*')
    .eq('organization_id', org);
  expect(privateRead.error).toBeNull();
  expect(privateRead.data).toEqual([]);
  expect(
    (await staff.rpc('mutate_procurement_cohort_consent_v1', { p_command: optIn })).error?.code,
  ).toBe('42501');
  expect(
    (await service.rpc('mutate_procurement_cohort_consent_v1', { p_command: optIn })).error?.code,
  ).toBe('42501');
  expect(
    (
      await sb
        .from('procurement_cohort_opt_ins')
        .update({ opted_in: true })
        .eq('organization_id', org)
    ).error?.code,
  ).toBe('42501');
  const anonymous = createClient<Database>(
    url,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    options,
  );
  expect(
    (await anonymous.rpc('mutate_procurement_cohort_consent_v1', { p_command: optIn })).error?.code,
  ).toBe('42501');

  await staleTab.reload();
  await expect(stalePanel).toContainText('Permission: Off');
  await expect(stalePanel.getByRole('checkbox')).not.toBeChecked();
  await stalePanel.getByRole('checkbox').check();
  expect(await change(staleTab, 'Save permission')).toMatchObject({
    data: { consent: { optedIn: true, revision: 3 } },
  });
  expect(await change(staleTab, 'Withdraw permission')).toMatchObject({
    data: { consent: { optedIn: false, revision: 4 } },
  });
  const replay = await page.request.post(endpoint, {
    headers: { origin },
    data: { action: 'withdraw' },
  });
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({ data: { consent: { optedIn: false, revision: 4 } } });
  await page.reload();
  await expect(panel).toContainText('Permission: Off');
  await expect(panel).toContainText('Suggestions are not active');
  expect(await effects()).toEqual(before);
  expect(errors).toEqual([]);
  await staleTab.close();
});
