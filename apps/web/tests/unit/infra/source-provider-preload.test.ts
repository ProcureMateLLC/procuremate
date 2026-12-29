import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import type { getParsedNodeOptionsWithoutInspect as ParseNodeOptions } from 'next/dist/server/lib/utils';
// The initial CI change detector deliberately runs without installed packages.
// This Next-dependent regression belongs to the installed web suite instead.
test('Next child preserves every external fixture without contacting a provider', () => {
  const configured = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {localEnvironment,gmailFixtureEnvironment,cloverFixtureEnvironment,squareFixtureEnvironment} from './.github/ci/e2e-local.mjs';
    const env={...localEnvironment(process.env),NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:15431',QA_REQUIRE_LOCAL:'1'};
    Object.assign(env,gmailFixtureEnvironment(env));
    Object.assign(env,cloverFixtureEnvironment(env));
    Object.assign(env,squareFixtureEnvironment(env));
    process.stdout.write(JSON.stringify(env));
  `,
    ],
    { cwd: new URL('../../../../..', import.meta.url), encoding: 'utf8', windowsHide: true },
  );
  assert.equal(configured.status, 0, configured.stderr);
  const env = JSON.parse(configured.stdout) as NodeJS.ProcessEnv;
  const require = createRequire(import.meta.url);
  const { getParsedNodeOptionsWithoutInspect } = require('next/dist/server/lib/utils') as {
    getParsedNodeOptionsWithoutInspect: typeof ParseNodeOptions;
  };
  const saved = process.env.NODE_OPTIONS;
  let preload: string;
  try {
    process.env.NODE_OPTIONS = env.NODE_OPTIONS;
    const parsed = getParsedNodeOptionsWithoutInspect().require;
    assert.equal(typeof parsed, 'string');
    preload = String(parsed);
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  }
  delete env.NODE_OPTIONS;
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `
    globalThis.fetch = async () => { throw Error('Unexpected provider network request'); };
    require(process.argv[1]);
    (async () => {
      const response = await fetch('https://apisandbox.dev.clover.com/oauth/v2/token', {
        method: 'POST', body: JSON.stringify({ client_id: 'local-only-clover-client',
          client_secret: 'local-only-clover-secret', code: 'local-only-clover-code' })
      });
      if ((await response.json()).access_token !== 'local-only-clover-access') throw Error('Clover fixture missing');
      const square = await fetch('https://connect.squareupsandbox.com/oauth2/token', {
        method: 'POST', headers: { 'Square-Version': '2026-09-16' },
        body: JSON.stringify({ client_id: 'local-only-square-client',
          client_secret: 'local-only-square-secret', code: 'LOCAL-SQUARE-child' })
      });
      if ((await square.json()).merchant_id !== 'LOCAL-SQUARE-child') throw Error('Square fixture missing');
      const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
      for (const id of ids) {
        const token = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST', body: new URLSearchParams({code:'local-only-code-'+id})
        }).then(r=>r.json());
        const refreshed = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST', body: new URLSearchParams({refresh_token:token.refresh_token})
        }).then(r=>r.json());
        const profile = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
          headers: {Authorization:'Bearer '+refreshed.access_token}
        }).then(r=>r.json());
        if(profile.emailAddress !== 'purchasing-e2e+'+id+'@example.test') throw Error('Gmail retries reused a mailbox');
      }
    })().catch(error => { process.stderr.write(error.message); process.exitCode = 1; });
  `,
      preload,
    ],
    { env, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(child.status, 0, child.stderr);
  const missing = spawnSync(
    process.execPath,
    [
      '-e',
      `
    globalThis.fetch = async () => { throw Error('Unexpected provider network request'); };
    require(process.argv[1]);
    fetch('https://apisandbox.dev.clover.com/oauth/v2/token', { method: 'POST' })
      .then(() => { throw Error('Missing fixture was accepted'); })
      .catch(error => {
        if (error.message !== 'Unmatched source-provider request in local fixture') {
          process.stderr.write(error.message); process.exitCode = 1;
        }
      });
  `,
      preload,
    ],
    {
      env: { ...env, QA_CLOVER_FIXTURE: '0' },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(missing.status, 0, missing.stderr);
});
