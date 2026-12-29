import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyAuthRedirect } from '../verify-auth-redirect.mjs';

const supabaseUrl = 'https://project.supabase.co';

function fixture({ missing = false, broad = false, wrongProvider = false } = {}) {
  const redirects = new Map();
  const requests = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    requests.push(url);
    assert.equal(url.origin, supabaseUrl, 'must never visit Google or the app callback');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    if (url.pathname === '/auth/v1/authorize') {
      assert.equal(url.searchParams.get('code_challenge_method'), 's256');
      assert.match(url.searchParams.get('code_challenge'), /^[a-zA-Z0-9_-]{43}$/);
      assert.equal(options.headers.cookie, undefined, 'do not reuse a previous flow cookie');
      const state = `private-state-${redirects.size}`;
      redirects.set(state, url.searchParams.get('redirect_to'));
      return new Response(null, {
        status: 302,
        headers: {
          location: `https://${wrongProvider ? 'example.test' : 'accounts.google.com'}/o/oauth2/auth?state=${state}`,
          'set-cookie': `oauth=private-cookie-${state}; Secure; HttpOnly; Path=/`,
        },
      });
    }
    assert.equal(url.pathname, '/auth/v1/callback');
    const state = url.searchParams.get('state');
    assert.equal(options.headers.cookie, `oauth=private-cookie-${state}`);
    assert.equal(url.searchParams.get('error'), 'access_denied');
    assert.equal(url.searchParams.has('code'), false);
    const requested = redirects.get(state);
    const allowed =
      !missing &&
      (broad || /^procuremate:\/\/auth\/callback\?sb_flow_id=[a-f0-9]{32}$/.test(requested));
    return new Response(null, {
      status: 302,
      headers: {
        location: `${allowed ? requested + '&' : 'https://www.procuremateai.com/?'}error=access_denied&error_description=mobile_release_redirect_probe#error=access_denied`,
      },
    });
  };
  return { fetchImpl, requests };
}

test('accepts a constrained callback and denies wrong host, path and glob near-match', async () => {
  const { fetchImpl, requests } = fixture();
  const result = await verifyAuthRedirect({ supabaseUrl, fetchImpl });
  assert.equal(result.length, 4);
  assert.ok(result.every((entry) => entry.ok));
  assert.equal(requests.length, 8);
  assert.doesNotMatch(JSON.stringify(result), /private-state|private-cookie|code_challenge/);
});

test('detects the production regression: mobile callback falls back to website', async () => {
  const result = await verifyAuthRedirect({ supabaseUrl, ...fixture({ missing: true }) });
  assert.equal(result[0].ok, false);
  assert.ok(result.slice(1).every((entry) => entry.ok));
});

test('rejects a broad scheme wildcard', async () => {
  const result = await verifyAuthRedirect({ supabaseUrl, ...fixture({ broad: true }) });
  assert.equal(result[0].ok, true);
  assert.ok(result.slice(1).every((entry) => !entry.ok));
});

test('does not follow an unexpected provider or submit its state to the callback', async () => {
  const { fetchImpl, requests } = fixture({ wrongProvider: true });
  const result = await verifyAuthRedirect({ supabaseUrl, fetchImpl });
  assert.ok(result.every((entry) => !entry.ok));
  assert.ok(requests.every((url) => url.pathname === '/auth/v1/authorize'));
});

test('fails closed without putting network exception contents in output', async () => {
  const result = await verifyAuthRedirect({
    supabaseUrl,
    fetchImpl: () => {
      throw new Error('private-cookie secret-state');
    },
  });
  assert.ok(result.every((entry) => !entry.ok));
  assert.doesNotMatch(JSON.stringify(result), /private-cookie|secret-state/);
});

test('rejects untrusted project origins before any request', async () => {
  for (const invalid of [
    'http://project.supabase.co',
    'https://project.supabase.co.evil.test',
    'https://user@project.supabase.co',
    'https://project.supabase.co/path',
  ]) {
    await assert.rejects(() =>
      verifyAuthRedirect({
        supabaseUrl: invalid,
        fetchImpl: () => assert.fail('must not make a request'),
      }),
    );
  }
});
