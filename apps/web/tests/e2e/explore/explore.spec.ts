/**
 * Host spec for the exploratory QA agent (PM-357). Runs only under the
 * `qa-explore` project — which the qa-explore workflow invokes nightly against
 * production — and self-skips without an Anthropic key or QA auth, so it can
 * sit in the repo without affecting PR CI.
 *
 * The spec PASSES even when the agent reports findings: findings are triage
 * material for humans (filed as GitHub issues by the workflow), not build
 * verdicts. It fails only if the harness itself breaks.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, expect } from '@playwright/test';
import { explore } from './explorer';

const FINDINGS_PATH = join(__dirname, '../../../test-results/explore-findings.json');

test('exploratory agent walks the app and records findings', async ({ page }, testInfo) => {
  // Explicit opt-in on top of the key check: a local `test:e2e` with an
  // exported ANTHROPIC_API_KEY must not silently start a paid agent session.
  test.skip(process.env.QA_EXPLORE !== '1', 'Set QA_EXPLORE=1 to run the exploratory agent.');
  test.skip(
    !process.env.ANTHROPIC_API_KEY,
    'ANTHROPIC_API_KEY not set — exploratory agent skipped.',
  );
  test.skip(process.env.QA_AUTH_READY !== '1', 'QA org auth not ready — see global.setup.ts.');

  const result = await explore(page);

  const payload = JSON.stringify(result, null, 2);
  mkdirSync(dirname(FINDINGS_PATH), { recursive: true });
  writeFileSync(FINDINGS_PATH, payload);
  await testInfo.attach('explore-findings', { body: payload, contentType: 'application/json' });

  // The agent must have actually explored, not bailed on turn one.
  expect(result.turns).toBeGreaterThan(1);
  expect(result.summary.length).toBeGreaterThan(0);
});
