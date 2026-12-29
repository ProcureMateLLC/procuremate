import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';

// Playwright loads this file as CJS (no `"type": "module"` in package.json),
// so `__dirname` is available as a node-CJS global. Using `import.meta.url`
// here errors with "exports is not defined in ES module scope".

/**
 * Local dev runs Playwright against the `next dev` server (Playwright spawns it
 * via the `webServer` block below). PR CI uses the same code with a disposable,
 * fully migrated Supabase stack. An explicitly supplied PLAYWRIGHT_BASE_URL
 * remains available for separately authorized deployed-target testing.
 */
const useDeployedTarget = Boolean(process.env.PLAYWRIGHT_BASE_URL);
const localPort = Number(process.env.PLAYWRIGHT_LOCAL_PORT ?? '3000');
if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535)
  throw new Error('Invalid PLAYWRIGHT_LOCAL_PORT');
const localURL = `http://localhost:${localPort}`;

// Vercel Deployment Protection blocks anonymous access to preview URLs. With a
// bypass secret set, every request carries the bypass header and asks Vercel to
// also set the bypass cookie so full-page navigations pass too.
const vercelBypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;

// Path the chat streaming harness (lib/chat/anthropic-stream.ts) reads scripted
// Anthropic responses from. The Argus e2e suite writes this file fresh per test
// (see tests/e2e/qa/argus.spec.ts). It lives under
// tests/e2e/fixtures/chat/_runtime/ which is gitignored.
const CHAT_TEST_SCRIPT_PATH = join(__dirname, 'tests/e2e/fixtures/chat/_runtime/active.json');

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  // Both targets pay real costs the 30s default doesn't fit: CI (qa mode)
  // boots `next dev` and compiles on demand; local runs fan many workers onto
  // ONE dev server, so first-navigation contention is normal, not a failure.
  timeout: process.env.CI ? 90_000 : 60_000,
  // Bound the WHOLE run below the CI job's timeout-minutes so a pile-up of
  // slow failures (retries:2 × workers:1 × 90s each) FAILS with a report
  // instead of hitting the workflow cap, which CANCELS the job and skips the
  // `if: failure()` report upload — the run that most needs explaining was
  // the one that discarded its evidence (see test.yml's e2e comment / OQ-8).
  // The full admin + staff suite includes cold route compilation and serial
  // chat retries. Keep time for every journey and still upload a report before
  // the workflow's 40-minute cap (including install and browser setup).
  globalTimeout: process.env.CI ? 30 * 60_000 : 0,
  reporter: process.env.CI ? [['github'], ['list'], ['html', { open: 'never' }]] : 'html',
  // Visual snapshots (PM-358): baselines are LINUX renders (CI's platform), so
  // local darwin runs skip toHaveScreenshot comparisons — font rasterization
  // differs per OS and would false-positive every shot. Generate/compare
  // locally via the Playwright Docker image with QA_VISUAL=1 (see
  // tests/e2e/README.md).
  ignoreSnapshots: !process.env.CI && process.env.QA_VISUAL !== '1',
  // One baseline set (linux), so no platform suffix in the path.
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFileName}/{arg}{ext}',
  expect: {
    toHaveScreenshot: {
      // Sub-percent tolerance absorbs antialiasing jitter without letting a
      // real style break (color/spacing/layout) pass.
      maxDiffPixelRatio: 0.01,
    },
  },
  // Seeds the stable QA org and mints admin/staff storageState for the qa-*
  // projects (PM-353). Without Supabase credentials it writes empty states and
  // the qa specs skip themselves.
  globalSetup: './tests/e2e/global.setup.ts',
  use: {
    // `||` not `??`: CI passes an EMPTY PLAYWRIGHT_BASE_URL in qa mode (no preview/staging);
    // that means "boot localhost", matching `useDeployedTarget` above, not baseURL ''.
    baseURL: process.env.PLAYWRIGHT_BASE_URL || localURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    extraHTTPHeaders: vercelBypass
      ? {
          'x-vercel-protection-bypass': vercelBypass,
          'x-vercel-set-bypass-cookie': 'true',
        }
      : {},
  },
  projects: [
    // Legacy suites manage auth per-test (fixtures/auth.ts form login or
    // helpers/foundation.ts seeded cookies); they must not load the qa
    // storageState, and the qa specs must not run without it — hence the
    // directory split.
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: ['**/qa/**', '**/explore/**', '**/billing/**'],
    },
    {
      name: 'Mobile Safari',
      use: { ...devices['iPhone 14'] },
      testIgnore: ['**/qa/**', '**/explore/**', '**/billing/**'],
    },
    // Authenticated-by-default projects (PM-353): one signed-in admin and one
    // staff session in the stable QA org, minted once in global setup.
    {
      name: 'qa-admin',
      testMatch: 'qa/*.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        storageState: join(__dirname, 'tests/e2e/.auth/admin.json'),
      },
    },
    {
      name: 'qa-staff',
      testMatch: 'qa/staff/*.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        storageState: join(__dirname, 'tests/e2e/.auth/staff.json'),
      },
    },
    // Stripe billing lifecycle against test mode + test clocks (PM-355). Its own
    // project because these specs drive the Stripe API rather than a page, so
    // running them once per browser engine would just bill twice for nothing.
    // Excluded from chromium/Mobile Safari above for the same reason. Every spec
    // self-skips unless stripeE2eGate() allows it, so a default `test:e2e` run
    // without STRIPE_E2E=1 simply reports them skipped.
    // Long timeout: advancing a clock replays a month of billing server-side.
    {
      name: 'billing',
      testMatch: 'billing/*.spec.ts',
      timeout: 5 * 60_000,
      retries: 0,
      use: { ...devices['Desktop Chrome'] },
    },
    // Exploratory QA agent (PM-357): a Claude tool-use loop driving the page.
    // Never part of default/PR runs — only the qa-explore workflow selects it
    // (--project=qa-explore), and the spec self-skips without ANTHROPIC_API_KEY.
    // Long timeout: one "test" is a whole bounded exploration session.
    {
      name: 'qa-explore',
      testMatch: 'explore/*.spec.ts',
      timeout: 15 * 60_000,
      retries: 0,
      use: {
        ...devices['Desktop Chrome'],
        storageState: join(__dirname, 'tests/e2e/.auth/admin.json'),
      },
    },
  ],
  webServer: useDeployedTarget
    ? undefined
    : {
        // Match `next build`'s webpack compiler. The normal dev script opts into
        // Turbopack, whose font loader can fail before Playwright reaches a page.
        command: `npm exec -- next dev --port ${localPort}`,
        url: localURL,
        reuseExistingServer: !process.env.CI && process.env.QA_REQUIRE_LOCAL !== '1',
        timeout: 120_000,
        env: {
          ...process.env,
          // This is a development server: its webpack runtime needs the dev CSP.
          // NODE_ENV=test serves production CSP and blocks hydration (unsafe-eval).
          NODE_ENV: 'development',
          CHAT_TEST_SCRIPT_PATH,
          // The Restock board is behind a team-only preview allowlist in prod.
          // The buy specs test the BOARD, not the gate (that's unit-tested), and
          // the seeded QA accounts aren't on any allowlist — so open it here
          // rather than teaching six specs about an env var.
          NEXT_PUBLIC_RESTOCK_READY: 'true',
        } as Record<string, string>,
      },
});
