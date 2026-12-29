/**
 * Responsive layout checks for the camera surfaces this PR rebuilt.
 *
 * Deliberately NOT snapshot-based: the sibling visual.spec.ts compares against
 * Linux baselines, which makes it useless for an ad-hoc pass on a dev machine.
 * These are behavioural layout assertions instead, so they are meaningful on
 * any platform and cannot flake on font rasterization.
 *
 * The failure modes being guarded are the ones this codebase has actually
 * shipped before (see the mobile-viewport notes in docs): a page that scrolls
 * horizontally on a phone, and controls that render off-screen or too small to
 * tap because a fixed-width child escaped its container.
 */
import { test, expect, devices, type Page } from '@playwright/test';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

/** Surfaces this PR owns. /camera/connect is included because it is the one
 *  that renders the widest content (the per-camera board + live preview). */
const SURFACES = [
  { path: '/camera', name: 'camera hub' },
  { path: '/camera/connect', name: 'connect wizard' },
  { path: '/inventory/review', name: 'needs review queue' },
] as const;

const VIEWPORTS = [
  { label: 'iPhone 14', ...devices['iPhone 14'].viewport! },
  { label: 'iPad portrait', width: 768, height: 1024 },
  { label: 'desktop', width: 1440, height: 900 },
] as const;

async function settle(page: Page, path: string) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('load');
  // `load` is NOT sufficient here. /camera is a server component that calls
  // redirect('/settings/cameras'), and in the App Router that
  // replays as a CLIENT-side navigation after hydration — i.e. after `load` has already
  // resolved. Evaluating then dies with "Execution context was destroyed". So wait for
  // the URL to actually stop moving before measuring anything.
  // Give hydration time to fire that redirect BEFORE testing for stability —
  // checking immediately would see an unchanged URL and break out too early.
  await page.waitForTimeout(1500);
  let seen = page.url();
  for (let i = 0; i < 10; i += 1) {
    await page.waitForTimeout(300);
    const current = page.url();
    if (current === seen) break;
    seen = current;
  }
  // The camera surfaces poll the bridge/setup endpoints, so networkidle never
  // arrives; give the settled document a beat to paint.
  await page.waitForTimeout(500);
}

const MEASURE_ATTEMPTS = 3;

/** Run `fn` against the page, retrying a bounded number of times when a late
 *  navigation destroys the execution context mid-call, or when `fn` answers
 *  null because the new document has no documentElement yet. Belt-and-braces
 *  behind settle(): the redirect is a race, and a flaky layout guard is worse
 *  than no layout guard. */
async function measure<T>(page: Page, fn: () => Promise<T | null>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const value = await fn();
      if (value !== null) return value;
    } catch (error) {
      if (!/Execution context was destroyed/i.test(String(error))) throw error;
      if (attempt >= MEASURE_ATTEMPTS) throw error;
    }
    if (attempt >= MEASURE_ATTEMPTS) {
      throw new Error(`document.documentElement was still missing after ${attempt} attempts`);
    }
    // Wait for the replacement document; a timeout just leads to the next try.
    await page
      .waitForFunction(() => document.documentElement !== null, null, { timeout: 5_000 })
      .catch(() => undefined);
  }
}

for (const viewport of VIEWPORTS) {
  for (const surface of SURFACES) {
    test(`${surface.name} has no horizontal overflow at ${viewport.label}`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        storageState: 'tests/e2e/.auth/admin.json',
      });
      const page = await context.newPage();
      try {
        await settle(page, surface.path);

        const overflow = await measure(page, () =>
          page.evaluate(() => {
            const doc = document.documentElement;
            if (!doc) return null;
            const offenders: { tag: string; cls: string; right: number }[] = [];
            if (doc.scrollWidth > doc.clientWidth) {
              for (const el of Array.from(document.querySelectorAll('body *'))) {
                const rect = el.getBoundingClientRect();
                if (rect.width > 0 && rect.right > doc.clientWidth + 1) {
                  offenders.push({
                    tag: el.tagName.toLowerCase(),
                    cls: (el.className || '').toString().slice(0, 80),
                    right: Math.round(rect.right),
                  });
                }
              }
            }
            return {
              scrollWidth: doc.scrollWidth,
              clientWidth: doc.clientWidth,
              offenders: offenders.slice(0, 5),
            };
          }),
        );

        expect(
          overflow.scrollWidth,
          `page scrolls horizontally (${overflow.scrollWidth} > ${overflow.clientWidth}). ` +
            `Widest offenders: ${JSON.stringify(overflow.offenders)}`,
        ).toBeLessThanOrEqual(overflow.clientWidth + 1);
      } finally {
        await context.close();
      }
    });
  }
}

test('camera hub primary action is reachable and tappable on a phone', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: devices['iPhone 14'].viewport!,
    storageState: 'tests/e2e/.auth/admin.json',
  });
  const page = await context.newPage();
  try {
    await settle(page, '/camera');
    await expect(
      page.getByRole('heading', {
        name: /Add camera monitoring with Pro|Camera monitoring is paused/,
      }),
      'The camera QA fixture must have Pro camera capacity; rerun global setup to synchronize its entitlements.',
    ).toHaveCount(0);
    // The header always offers Add camera, which goes to /camera/connect whether or
    // not Helper setup is enabled. A retired "Use this device" CTA must not satisfy
    // this check.
    const cta = page.getByRole('link', { name: /^add camera$/i }).first();
    await expect(cta).toBeVisible({ timeout: 20_000 });
    const box = await cta.boundingBox();
    expect(box, 'primary action has no layout box').not.toBeNull();
    // 44px is the platform minimum touch target; allow 1px for sub-pixel layout.
    expect(box!.height, 'primary action is below the 44px touch target').toBeGreaterThanOrEqual(43);
    expect(box!.x, 'primary action starts off the left edge').toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, 'primary action extends past the right edge').toBeLessThanOrEqual(
      devices['iPhone 14'].viewport!.width + 1,
    );
  } finally {
    await context.close();
  }
});
