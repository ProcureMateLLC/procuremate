import { expect, test } from '@playwright/test';

const state = 'a'.repeat(64);
const code = 'synthetic-desktop-auth-code';

test('desktop OAuth callback relays the code without disclosing its URL as a referrer', async ({
  request,
}) => {
  const response = await request.get(`/auth/callback?desktop_state=${state}&code=${code}`, {
    maxRedirects: 0,
  });

  expect(response.status()).toBe(307);
  expect(response.headers()['cache-control']).toBe('no-store');
  expect(response.headers()['referrer-policy']).toBe('no-referrer');
  const location = new URL(response.headers()['location']!);
  expect(location.pathname).toBe('/auth/desktop');
  expect(location.searchParams.get('desktop_state')).toBe(state);
  expect(location.searchParams.get('code')).toBe(code);
});

test('desktop return page protects the code while offering the app handoff', async ({
  request,
}) => {
  const response = await request.get(`/auth/desktop?desktop_state=${state}&code=${code}`);

  expect(response.status()).toBe(200);
  expect(response.headers()['referrer-policy']).toBe('no-referrer');
  expect(await response.text()).toContain(
    `procuremate://auth/callback?state=${state}&amp;code=${code}`,
  );
});
