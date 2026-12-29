import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyStoreLinks } from '../verify-store-links.mjs';

const fingerprint = Array(32).fill('AB').join(':');
const options = {
  origin: 'https://app.example.test',
  appleAppId: 'TEAM.com.procuremate.app',
  androidFingerprint: fingerprint,
};

function fixture(overrides = {}) {
  const responses = {
    '/support': ['<h1>ProcureMate support</h1>', 'text/html'],
    '/account-deletion': ['<h1>Delete your ProcureMate account</h1>', 'text/html'],
    '/privacy': ['<h1>Privacy policy</h1>', 'text/html'],
    '/.well-known/apple-app-site-association': [
      JSON.stringify({
        applinks: { details: [{ appID: options.appleAppId, paths: ['/auth/callback*'] }] },
      }),
      'application/json',
    ],
    '/.well-known/assetlinks.json': [
      JSON.stringify([
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.procuremate.app',
            sha256_cert_fingerprints: [fingerprint],
          },
        },
      ]),
      'application/json',
    ],
  };
  return async (url, request) => {
    assert.equal(request.redirect, 'manual');
    assert.equal(request.credentials, 'omit');
    assert.ok(request.signal instanceof AbortSignal);
    const path = new URL(url).pathname;
    if (overrides[path]) return overrides[path]();
    const [body, type] = responses[path];
    return new Response(body, { headers: { 'content-type': type } });
  };
}

test('accepts public pages and associations for the expected signed apps', async () => {
  const result = await verifyStoreLinks({ ...options, fetchImpl: fixture() });
  assert.equal(result.length, 5);
  assert.ok(result.every((check) => check.ok));
});

test('rejects login redirects and login HTML served with status 200', async () => {
  const result = await verifyStoreLinks({
    ...options,
    fetchImpl: fixture({
      '/support': () =>
        new Response(null, { status: 307, headers: { location: '/login?redirect=/support' } }),
      '/account-deletion': () =>
        new Response('<h1>Sign in</h1>', { headers: { 'content-type': 'text/html' } }),
    }),
  });
  assert.equal(result[0].ok, false);
  assert.match(result[0].error, /307/);
  assert.equal(result[1].ok, false);
  assert.match(result[1].error, /expected heading/);
});

test('rejects an unrelated Apple app and an Android statement with the wrong signer', async () => {
  const result = await verifyStoreLinks({
    ...options,
    fetchImpl: fixture({
      '/.well-known/apple-app-site-association': () =>
        Response.json({
          applinks: { details: [{ appID: 'OTHER.com.procuremate.app', paths: ['*'] }] },
        }),
      '/.well-known/assetlinks.json': () =>
        Response.json([
          {
            relation: ['delegate_permission/common.handle_all_urls'],
            target: {
              namespace: 'android_app',
              package_name: 'com.procuremate.app',
              sha256_cert_fingerprints: [Array(32).fill('CD').join(':')],
            },
          },
        ]),
    }),
  });
  assert.equal(result[3].ok, false);
  assert.equal(result[4].ok, false);
});

test('reports missing, malformed and unreachable endpoints without response contents', async () => {
  const result = await verifyStoreLinks({
    ...options,
    fetchImpl: fixture({
      '/support': () => {
        throw new Error('private transport details');
      },
      '/.well-known/apple-app-site-association': () =>
        new Response('{broken private body', { headers: { 'content-type': 'application/json' } }),
      '/.well-known/assetlinks.json': () =>
        Response.json({ error: 'not provisioned' }, { status: 404 }),
    }),
  });
  assert.equal(result.filter((check) => !check.ok).length, 3);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('rejects credentials, non-HTTPS origins and invalid signing inputs before fetching', async () => {
  const fetchImpl = () => assert.fail('invalid configuration must not make a request');
  for (const change of [
    { origin: 'http://app.example.test' },
    { origin: 'https://user:secret@app.example.test' },
    { origin: 'https://app.example.test/path' },
    { androidFingerprint: 'placeholder' },
    { appleAppId: '' },
  ]) {
    await assert.rejects(verifyStoreLinks({ ...options, ...change, fetchImpl }));
  }
});
