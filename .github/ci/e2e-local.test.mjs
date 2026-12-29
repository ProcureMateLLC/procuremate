import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertLocalStatus,
  assertMigrationVersions,
  localEnvironment,
  gmailFixtureEnvironment,
  stockFixtureEnvironment,
  cloverFixtureEnvironment,
  squareFixtureEnvironment,
} from './e2e-local.mjs';

test('Square fixture replaces secrets only for an explicitly owned loopback backend', () => {
  assert.throws(() =>
    squareFixtureEnvironment({
      NEXT_PUBLIC_SUPABASE_URL: 'https://hosted.supabase.co',
      QA_REQUIRE_LOCAL: '1',
    }),
  );
  assert.throws(() =>
    squareFixtureEnvironment({ NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:15431' }),
  );
  const env = squareFixtureEnvironment({
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:15431',
    QA_REQUIRE_LOCAL: '1',
    SQUARE_CLIENT_SECRET: 'unapproved',
  });
  assert.equal(env.SQUARE_CLIENT_SECRET, 'local-only-square-secret');
  assert.equal(env.SQUARE_ENVIRONMENT, 'sandbox');
  assert.match(env.NODE_OPTIONS, /source-providers\.cjs/);
});

test('Clover HTTP double and configuration require an owned local target', () => {
  assert.throws(() =>
    cloverFixtureEnvironment({
      NEXT_PUBLIC_SUPABASE_URL: 'https://hosted.supabase.co',
      QA_REQUIRE_LOCAL: '1',
    }),
  );
  assert.throws(() =>
    cloverFixtureEnvironment({ NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:15431' }),
  );
  const result = cloverFixtureEnvironment({
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:15431',
    QA_REQUIRE_LOCAL: '1',
    CLOVER_CLIENT_SECRET: 'unapproved-secret',
  });
  assert.equal(result.CLOVER_CLIENT_SECRET, 'local-only-clover-secret');
  assert.equal(result.CLOVER_ENVIRONMENT, 'sandbox');
  assert.match(result.NODE_OPTIONS, /source-providers\.cjs/);
});

test('controlled stock activation is confined to an explicitly owned local backend', () => {
  assert.throws(() =>
    stockFixtureEnvironment({
      NEXT_PUBLIC_SUPABASE_URL: 'https://hosted.supabase.co',
      QA_REQUIRE_LOCAL: '1',
    }),
  );
  assert.throws(() =>
    stockFixtureEnvironment({ NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:15431' }),
  );
  assert.deepEqual(
    stockFixtureEnvironment({
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:15431',
      QA_REQUIRE_LOCAL: '1',
    }),
    { POS_STOCK_ACTIVATION_ENABLED: 'true' },
  );
});

test('disposable process cannot inherit remote targets or provider credentials', () => {
  assert.deepEqual(
    localEnvironment({
      PATH: '/bin',
      CI: 'true',
      HOME: '/tmp',
      NEXT_PUBLIC_SUPABASE_URL: 'https://hosted.supabase.co',
      SUPABASE_ACCESS_TOKEN: 'secret',
      SUPABASE_SERVICE_ROLE_KEY: 'secret',
      ZINC_API_KEY: 'secret',
      ANTHROPIC_API_KEY: 'secret',
      PLAYWRIGHT_BASE_URL: 'https://production.example',
      NODE_OPTIONS: '--require=untrusted.js',
      VERCEL_AUTOMATION_BYPASS_SECRET: 'secret',
    }),
    { PATH: '/bin', CI: 'true', HOME: '/tmp' },
  );
});

test('status must identify both owned local ports, not merely a localhost API', () => {
  const status = {
    API_URL: 'http://127.0.0.1:15431',
    DB_URL: 'postgresql://postgres:test@localhost:15432/postgres',
    ANON_KEY: 'local',
    SERVICE_ROLE_KEY: 'local',
  };
  assert.doesNotThrow(() => assertLocalStatus(status, 15431));
  for (const override of [
    { API_URL: 'https://hosted.supabase.co:15431' },
    { DB_URL: 'postgresql://postgres:test@db.hosted.supabase.co:15432/postgres' },
    { DB_URL: 'postgresql://postgres:test@localhost:54322/postgres' },
    { SERVICE_ROLE_KEY: '' },
  ])
    assert.throws(() => assertLocalStatus({ ...status, ...override }, 15431));
});

test('migration receipt requires the exact full checkout ledger', () => {
  const files = ['0001_initial_schema.sql', '20261026010000_consumption_effective_history.sql'];
  assert.doesNotThrow(() => assertMigrationVersions(files, ['20261026010000', '0001']));
  assert.throws(() => assertMigrationVersions(files, ['0001']));
  assert.throws(() => assertMigrationVersions(files, ['0001', '20261026010000', '20261027000000']));
});

test('Google HTTP doubles cannot load against a hosted target or inherit provider credentials', () => {
  assert.throws(() =>
    gmailFixtureEnvironment({
      NEXT_PUBLIC_SUPABASE_URL: 'https://hosted.supabase.co',
      QA_REQUIRE_LOCAL: '1',
    }),
  );
  assert.throws(() =>
    gmailFixtureEnvironment({ NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:15431' }),
  );
  const first = gmailFixtureEnvironment({
    NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:15431',
    QA_REQUIRE_LOCAL: '1',
  });
  const second = gmailFixtureEnvironment({
    NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:15431',
    QA_REQUIRE_LOCAL: '1',
  });
  assert.equal(first.GMAIL_MAILBOX_CLIENT_SECRET, 'local-only-gmail-secret');
  assert.notEqual(first.SOURCE_CREDENTIAL_KEYS, second.SOURCE_CREDENTIAL_KEYS);
  assert.match(first.NODE_OPTIONS, /source-providers\.cjs/);
  assert.doesNotMatch(first.NODE_OPTIONS, /\\/);
  assert.deepEqual(localEnvironment(first), {});
});
