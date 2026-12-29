import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openSavedReviews } from '../helpers/purchase-review';
import { gmailConnectionsSchema } from '../../../lib/mailbox/gmail/contracts';

// Owned Supabase + real application OAuth state, routes, permissions, encryption
// and lifecycle. Google consent page and its HTTP endpoints are explicit doubles.
test.skip(
  process.env.QA_REQUIRE_LOCAL !== '1' || process.env.QA_GMAIL_FIXTURE !== '1',
  'Requires owned local runner and explicit Google HTTP double',
);
test('native Gmail authorization persists, pauses, resumes and disconnects through real routes', async ({
  page,
}) => {
  test.setTimeout(150_000);
  // Each attempt owns a distinct provider mailbox; reconnect preserves source history.
  const run = randomUUID();
  const mailbox = `purchasing-e2e+${run}@example.test`;
  const supplier = `Native Mail Fixture Supply ${run}`;
  await page.route('https://accounts.google.com/o/oauth2/v2/auth?*', async (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    expect(['localhost', '127.0.0.1']).toContain(callback.hostname);
    callback.search = new URLSearchParams({
      state: url.searchParams.get('state')!,
      code: `local-only-code-${run}`,
    }).toString();
    await route.fulfill({ status: 302, headers: { location: callback.href }, body: '' });
  });
  const ready = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/mailbox/gmail') && response.request().method() === 'GET',
  );
  await page.goto('/settings/purchasing');
  expect((await ready).status()).toBe(200);
  const panel = page.locator('#gmail-mailbox');
  const mailboxRow = panel
    .locator('.pm-home-row')
    .filter({ has: page.getByText(mailbox, { exact: true }) });

  const connect = panel.getByRole('button', { name: 'Connect Gmail / Google Workspace' });
  await expect(connect).toBeDisabled();
  await expect(panel.getByText(/entire Gmail mailbox/)).toBeVisible();
  await panel.getByLabel('Mailbox history').selectOption('30');
  await panel.getByRole('checkbox').check();
  const callback = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/mailbox/gmail/callback',
  );
  const connected = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/mailbox/gmail') && response.request().method() === 'GET',
  );
  await connect.click();
  expect((await callback).status()).toBe(303);
  const settings = await connected;
  expect(settings.status()).toBe(200);
  const data = (await settings.json()) as { data: { connections: unknown } };
  const connection = gmailConnectionsSchema
    .parse(data.data.connections)
    .find((entry) => entry.mailbox === mailbox);
  expect(connection).toBeDefined();
  await expect(page).toHaveURL(/mailbox=connected/);
  await expect(panel.getByText(mailbox, { exact: true })).toBeVisible();
  await expect(
    mailboxRow.getByText(
      'Connection authorization is saved. Selected evidence can be checked below when capture is available. Every purchase still requires review.',
    ),
  ).toBeVisible();
  const poll = mailboxRow.getByRole('button', { name: 'Check selected mail', exact: true });
  const healthPage = await page.context().newPage();
  await healthPage.goto('/reports/spend');
  // Target the active page, excluding React's hidden streamed segments.
  const health = healthPage
    .getByRole('main')
    .locator(`[data-source-id="${connection!.connectionId}"]`);
  await expect(health).toContainText('First capture is pending since');
  await expect(health.getByRole('link', { name: 'Review capture settings' })).toHaveAttribute(
    'href',
    '/settings/purchasing',
  );
  const firstPage = page.waitForResponse(
    (response) => response.url().endsWith('/sync') && response.request().method() === 'POST',
  );
  await poll.click();
  expect((await firstPage).status()).toBe(200);
  await expect(
    mailboxRow.getByText(/0 message candidates waiting for document capture; 1 awaiting review/),
  ).toBeVisible();
  const changes = page.waitForResponse(
    (response) => response.url().endsWith('/sync') && response.request().method() === 'POST',
  );
  await poll.click();
  expect((await changes).status()).toBe(200);
  await expect(
    mailboxRow.getByText(/0 message candidates waiting for document capture; 2 awaiting review/),
  ).toBeVisible();
  await expect(mailboxRow.getByText(/Selected message lists are up to date/)).toBeVisible();
  await healthPage.reload();
  await expect(health).toContainText('Next capture is scheduled for');
  await expect(health).not.toContainText('Capture overdue');
  const healthResponse = await healthPage.request.get('/api/buy/sources');
  expect(healthResponse.status()).toBe(200);
  expect(await healthResponse.text()).not.toMatch(
    /local-only-gmail-access|local-only-gmail-refresh|ciphertext|lease_token|account_key/,
  );
  // Synchronize on the real control transaction; a first local route request can
  // still be pending when the independent five-second UI assertion expires.
  const controlResponse = () =>
    page.waitForResponse(
      (response) =>
        /\/api\/mailbox\/gmail\/[a-f0-9-]+$/.test(new URL(response.url()).pathname) &&
        response.request().method() === 'POST',
    );
  const paused = controlResponse();
  await mailboxRow.getByRole('button', { name: 'Pause', exact: true }).click();
  expect((await paused).status()).toBe(200);
  await expect(mailboxRow.getByRole('button', { name: 'Resume', exact: true })).toBeVisible();
  await healthPage.reload();
  await expect(health.getByText('Paused', { exact: true })).toBeVisible();
  await expect(health).not.toContainText('Capture overdue');
  const resumed = controlResponse();
  await mailboxRow.getByRole('button', { name: 'Resume', exact: true }).click();
  expect((await resumed).status()).toBe(200);
  await expect(mailboxRow.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await healthPage.reload();
  await expect(health).toContainText('Capture overdue since');
  const metadata = await page.request.get('/api/mailbox/gmail');
  expect(metadata.status()).toBe(200);
  const text = await metadata.text();
  expect(text).not.toMatch(
    /local-only-gmail-access|local-only-gmail-refresh|ciphertext|binding_hash/,
  );
  await mailboxRow.getByRole('link', { name: 'Review captured documents' }).click();
  await openSavedReviews(page, (entry) => entry.supplier === supplier && entry.state === 'pending');
  await page
    .getByRole('button', { name: new RegExp(`${supplier}.*pending`) })
    .first()
    .click();
  await expect(page.getByText(/This preview contains extracted business fields/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Extracted email evidence' })).toContainText(
    'not the original email',
  );
  await page.getByRole('combobox', { name: /Exact inventory product/ }).selectOption('unallocated');
  await page
    .getByLabel('I checked this purchase and the exact amounts against the original source')
    .check();
  await page.getByRole('button', { name: 'Confirm purchase', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Receive items separately', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  // A different email describing the same invoice must be explicitly linked.
  await openSavedReviews(page, (entry) => entry.supplier === supplier && entry.state === 'pending');
  await page.getByRole('button', { name: new RegExp(`${supplier}.*pending`) }).click();
  await page.getByRole('combobox', { name: /Exact inventory product/ }).selectOption('unallocated');
  await page
    .getByLabel('I checked this purchase and the exact amounts against the original source')
    .check();
  await page.getByRole('button', { name: 'Confirm purchase', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Possible duplicate purchases' })).toBeVisible();
  await page.getByRole('button', { name: 'Link to this purchase', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Receive items separately', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Close review', exact: true }).click();
  await page.goto('/reports/spend?period=custom&start=2025-02-01&end=2025-02-28');
  const csv = page.getByRole('link', { name: 'Download purchases (CSV)' });
  const download = new URL((await csv.getAttribute('href'))!, page.url());
  const exported = await page.request.get(download.toString());
  expect(exported.status()).toBe(200);
  const purchaseRows = (await exported.text())
    .split(/\r?\n/)
    .filter((line) => line.includes(`"${supplier.toLowerCase()}"`));
  expect(purchaseRows).toHaveLength(1);
  expect(purchaseRows[0]).toContain('10000');
  const scope = JSON.parse(download.searchParams.get('request')!) as Record<string, unknown>;
  download.searchParams.delete('format');
  download.searchParams.set(
    'request',
    JSON.stringify({ ...scope, dateBasis: 'payment_settlement_at' }),
  );
  const cash = await page.request.get(download.toString());
  expect(cash.status()).toBe(200);
  expect((await cash.text()).toLowerCase()).not.toContain(supplier.toLowerCase());
  await page.goto('/settings/purchasing');
  const disconnected = controlResponse();
  await mailboxRow.getByRole('button', { name: 'Disconnect', exact: true }).click();
  expect((await disconnected).status()).toBe(200);
  await expect(panel.getByRole('status')).toHaveText(
    'Mailbox disconnected. Your verified business records are retained.',
  );
  await page.reload();
  await expect(mailboxRow.getByText(/— Disconnected/)).toBeVisible();
  await healthPage.reload();
  await expect(health.getByText('Disconnected', { exact: true })).toBeVisible();
  await expect(health).not.toContainText('Capture overdue');
  await healthPage.close();
  await expect(
    panel.getByRole('link', { name: 'Upload purchase records instead' }),
  ).toHaveAttribute('href', '/reports/spend');
});

test('denied consent is recoverable and the actual callback clears its one-use browser verifier', async ({
  page,
}) => {
  let reusedCallback = '';
  await page.route('https://accounts.google.com/o/oauth2/v2/auth?*', async (route) => {
    const url = new URL(route.request().url());
    const callback = new URL(url.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({
      state: url.searchParams.get('state')!,
      error: 'access_denied',
    }).toString();
    reusedCallback = callback.href;
    await route.fulfill({ status: 302, headers: { location: callback.href }, body: '' });
  });
  await page.goto('/settings/purchasing');
  const panel = page.locator('#gmail-mailbox');
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', { name: 'Connect Gmail / Google Workspace' }).click();
  await expect(page).toHaveURL(/mailbox=denied/);
  await expect(
    panel.getByRole('status').filter({ hasText: /Google permission was declined/ }),
  ).toHaveText(/Google permission was declined/);
  expect(
    (await page.context().cookies()).some((cookie) => cookie.name.startsWith('pm-gmail-')),
  ).toBe(false);
  await page.goto(reusedCallback);
  await expect(page).toHaveURL(/mailbox=invalid_state/);
  await expect(
    panel.getByRole('status').filter({ hasText: /expired or was already used/ }),
  ).toHaveText(/expired or was already used/);
});
