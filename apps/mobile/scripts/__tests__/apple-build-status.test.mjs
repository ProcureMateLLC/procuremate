import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { readAppleBuildStatus, waitForValidAppleBuild } from '../apple-build-status.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const env = {
  APPLE_STATUS_VERSION: '1.0.0',
  APPLE_STATUS_BUILD: '13',
  APP_STORE_CONNECT_KEY_ID: 'TESTKEY123',
  APP_STORE_CONNECT_ISSUER_ID: '11111111-2222-3333-4444-555555555555',
  APP_STORE_CONNECT_KEY_BASE64: Buffer.from(
    privateKey.export({ type: 'pkcs8', format: 'pem' }),
  ).toString('base64'),
};
const app = { data: { id: '6796141472', attributes: { bundleId: 'com.procuremate.app' } } };
const build = {
  data: [
    {
      type: 'builds',
      attributes: { version: '13', processingState: 'VALID', expired: false },
      relationships: {
        preReleaseVersion: { data: { id: 'version' } },
        buildBetaDetail: { data: { id: 'beta' } },
      },
    },
  ],
  included: [
    { id: 'version', type: 'preReleaseVersions', attributes: { version: '1.0.0' } },
    {
      id: 'beta',
      type: 'buildBetaDetails',
      attributes: {
        internalBuildState: 'IN_BETA_TESTING',
        externalBuildState: 'READY_FOR_BETA_SUBMISSION',
      },
    },
  ],
  privateUnrelatedData: 'private-payload-must-not-leave',
};

test('Apple status uses signed, short-lived GET scopes and returns only build states', async () => {
  const calls = [];
  const result = await readAppleBuildStatus(
    env,
    async (url, options) => {
      calls.push(url);
      assert.equal(new URL(url).origin, 'https://api.appstoreconnect.apple.com');
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      const token = options.headers.Authorization.slice(7);
      const [header, payload, signature] = token.split('.');
      assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), {
        alg: 'ES256',
        kid: 'TESTKEY123',
        typ: 'JWT',
      });
      const claims = JSON.parse(Buffer.from(payload, 'base64url'));
      assert.equal(claims.iat, 1_800_000_000);
      assert.equal(claims.exp - claims.iat, 120);
      assert.equal(claims.aud, 'appstoreconnect-v1');
      assert.equal(claims.iss, env.APP_STORE_CONNECT_ISSUER_ID);
      assert.ok(claims.scope.includes(`GET ${url.slice(new URL(url).origin.length)}`));
      assert.ok(claims.scope.every((scope) => scope.startsWith('GET /v1/')));
      assert.equal(
        verify(
          'sha256',
          Buffer.from(`${header}.${payload}`),
          { key: publicKey, dsaEncoding: 'ieee-p1363' },
          Buffer.from(signature, 'base64url'),
        ),
        true,
      );
      return { ok: true, json: async () => (calls.length === 1 ? app : build) };
    },
    1_800_000_000_000,
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(result, {
    bundleId: 'com.procuremate.app',
    version: '1.0.0',
    build: '13',
    processingState: 'VALID',
    expired: false,
    internalBuildState: 'IN_BETA_TESTING',
    externalBuildState: 'READY_FOR_BETA_SUBMISSION',
  });
  assert.doesNotMatch(JSON.stringify(result), /private-payload|PRIVATE KEY|TESTKEY123/);
});

test('invalid input or signing key is rejected before any API request', async () => {
  const request = () => {
    assert.fail('must not fetch');
  };
  await assert.rejects(
    readAppleBuildStatus({ ...env, APPLE_STATUS_BUILD: '13&x=1' }, request),
    /numeric build/,
  );
  await assert.rejects(
    readAppleBuildStatus({ ...env, APP_STORE_CONNECT_KEY_BASE64: 'private-value' }, request),
    /signing key is missing or invalid/,
  );
});

test('app identity and exact marketing version must match', async () => {
  await assert.rejects(
    readAppleBuildStatus(env, async () => ({
      ok: true,
      json: async () => ({ data: { id: 'other' } }),
    })),
    /app identity/,
  );
  let count = 0;
  await assert.rejects(
    readAppleBuildStatus({ ...env, APPLE_STATUS_VERSION: '2.0.0' }, async () => ({
      ok: true,
      json: async () => (++count === 1 ? app : build),
    })),
    /matching build/,
  );
});

test('upload verification waits for Apple processing and returns only a valid build', async () => {
  let buildReads = 0;
  let clock = 1_800_000_000_000;
  const result = await waitForValidAppleBuild(
    env,
    async (url) => {
      if (url.includes('/v1/apps/')) return { ok: true, json: async () => app };
      buildReads += 1;
      if (buildReads === 1) return { ok: true, json: async () => ({ data: [], included: [] }) };
      const body = structuredClone(build);
      body.data[0].attributes.processingState = buildReads === 2 ? 'PROCESSING' : 'VALID';
      return { ok: true, json: async () => body };
    },
    {
      timeoutMs: 100,
      pollMs: 10,
      now: () => clock,
      sleep: async (delay) => {
        clock += delay;
      },
    },
  );
  assert.equal(buildReads, 3);
  assert.equal(result.processingState, 'VALID');
});

test('upload verification fails on rejection or a bounded processing timeout', async () => {
  const rejected = structuredClone(build);
  rejected.data[0].attributes.processingState = 'INVALID';
  const responseFor = (body) => async (url) => ({
    ok: true,
    json: async () => (url.includes('/v1/apps/') ? app : body),
  });
  await assert.rejects(waitForValidAppleBuild(env, responseFor(rejected)), /rejected/);

  const processing = structuredClone(build);
  processing.data[0].attributes.processingState = 'PROCESSING';
  let clock = 1_800_000_000_000;
  await assert.rejects(
    waitForValidAppleBuild(env, responseFor(processing), {
      timeoutMs: 20,
      pollMs: 10,
      now: () => clock,
      sleep: async (delay) => {
        clock += delay;
      },
    }),
    /timed out/,
  );
});

test('upload verification retries transient status reads but fails permanent errors immediately', async () => {
  let clock = 1_800_000_000_000;
  let reads = 0;
  const result = await waitForValidAppleBuild(
    env,
    async (url) => {
      reads += 1;
      if (reads === 1) throw new Error('temporary transport failure');
      if (reads === 2) return { ok: false, status: 429, json: async () => ({}) };
      return {
        ok: true,
        json: async () => (url.includes('/v1/apps/') ? app : build),
      };
    },
    {
      timeoutMs: 100,
      pollMs: 10,
      now: () => clock,
      sleep: async (delay) => {
        clock += delay;
      },
    },
  );
  assert.equal(result.processingState, 'VALID');
  assert.equal(reads, 4);

  let sleeps = 0;
  await assert.rejects(
    waitForValidAppleBuild(env, async () => ({ ok: false, status: 401, json: async () => ({}) }), {
      sleep: async () => void (sleeps += 1),
    }),
    /HTTP 401/,
  );
  assert.equal(sleeps, 0);
});

test('provider and transport failures do not expose their payload', async () => {
  await assert.rejects(
    readAppleBuildStatus(env, async () => {
      throw new Error('private-provider-token');
    }),
    { message: 'Apple status request failed or timed out.' },
  );
  await assert.rejects(
    readAppleBuildStatus(env, async () => ({
      ok: false,
      status: 403,
      json: () => assert.fail('must not read error body'),
    })),
    { message: 'Apple status request returned HTTP 403.' },
  );
});
