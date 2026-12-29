import { expect, test } from '@playwright/test';
import { MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';

// This startup probe stays anonymous even when the QA admin project has a session.
test.use({ storageState: { cookies: [], origins: [] } });

test('serves the font-bearing layout and middleware', async ({ request }) => {
  const response = await request.get('/');
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('text/html');
  expect(response.headers()['x-request-id']).toBeTruthy();
  const html = await response.text();

  const stylesheets = [...html.matchAll(/href="([^"]*\/_next\/static\/css\/[^\"]+)"/g)].map(
    (match) => match[1]!,
  );
  expect(
    stylesheets.length,
    'the root layout must compile its stylesheet and fonts',
  ).toBeGreaterThan(0);
  const css = await Promise.all(
    [...new Set(stylesheets)].map(async (href) => {
      const asset = await request.get(href);
      expect(asset.status()).toBe(200);
      return asset.text();
    }),
  );
  expect(css.join('\n')).toContain('--font-dm-sans');

  const refused = await request.post('/api/agent/results', {
    headers: { [MOBILE_API_VERSION_HEADER]: '0', 'x-request-id': 'startup-middleware' },
  });
  expect(refused.status()).toBe(409);
  expect(refused.headers()['x-request-id']).toBe('startup-middleware');
  expect(await refused.json()).toMatchObject({
    ok: false,
    error: { code: 'mobile_version' },
  });
});

test('hydrates anonymous login controls under the server content security policy', async ({
  page,
}) => {
  const scriptErrors: string[] = [];
  page.on('pageerror', (error) => scriptErrors.push(error.message));

  await page.goto('/login');
  const password = page.getByLabel('Password', { exact: true });
  await expect(password).toHaveAttribute('type', 'password');
  expect(
    scriptErrors,
    'the browser must execute the client runtime, not just render server HTML',
  ).toEqual([]);

  await password.fill('synthetic-startup-password');
  await page.getByRole('button', { name: 'Show password', exact: true }).click();
  await expect(password).toHaveAttribute('type', 'text');
  await expect(password).toHaveValue('synthetic-startup-password');
  await page.getByRole('button', { name: 'Hide password', exact: true }).click();
  await expect(password).toHaveAttribute('type', 'password');
  expect(scriptErrors).toEqual([]);
});
