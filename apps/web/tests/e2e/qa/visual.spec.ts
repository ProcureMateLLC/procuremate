/**
 * Visual regression, phase 1 (PM-358): the "nothing crashed but it looks
 * wrong" net, scoped to surfaces that CANNOT flake from data churn — the qa
 * suite itself mutates inventory/requests mid-run, so full-page shots of
 * data-driven pages would self-flake. Coverage here:
 *
 *   - /login and /signup, full page: the public first impression, fully static.
 *   - The authed app sidebar (element shot): nav vocabulary, brand, spacing —
 *     the shared chrome every page wears.
 *   - The Restock board's header + tabs (element shot): tab vocabulary and
 *     the page's above-the-fold chrome. Live count badges hidden — see the test.
 *
 * Baselines are LINUX renders (CI's platform), regenerated on demand by the
 * `visual-baselines.yml` workflow — NOT locally and NOT via a Playwright
 * Docker image, which proved hazardous to host node_modules. Local darwin runs
 * skip comparison (config `ignoreSnapshots`) because font rasterization
 * differs per OS.
 */
import { test, expect, type Page } from '@playwright/test';
import { openRestock } from '../helpers/restock';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

/**
 * CI's qa mode boots `next dev` (no preview deployment exists for PR
 * branches), so Next's dev overlay lives in every page: a `<nextjs-portal>`
 * host at the bottom-left whose collapsed "N" pill sits over the sidebar
 * footer and the login/signup corners. Idle it is stable; any dev-only runtime
 * issue during the run expands it into a red "1 Issue" badge — 3,520px (0.03)
 * on #682, 2026-09-02, against a diff that touched nothing — and
 * `devIndicators: false` does not help, because Next still renders the issues
 * badge when the indicator is disabled. Hide the host before every shot: the
 * screenshots are about our chrome, not Next's. `mask` is the wrong tool for
 * the same reason as the count badges below (it paints after layout and
 * resolves to nothing on a production target, where the element never exists).
 */
async function hideDevOverlay(page: Page): Promise<void> {
  await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
}

test('login page renders on-design', async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  try {
    await page.goto('/login');
    await expect(page.getByLabel('Email')).toBeVisible({ timeout: 20_000 });
    await hideDevOverlay(page);
    await expect(page).toHaveScreenshot('login.png', {
      fullPage: true,
      animations: 'disabled',
    });
  } finally {
    await context.close();
  }
});

test('signup page renders on-design', async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  try {
    await page.goto('/signup');
    await expect(page.getByLabel('Email')).toBeVisible({ timeout: 20_000 });
    await hideDevOverlay(page);
    await expect(page).toHaveScreenshot('signup.png', {
      fullPage: true,
      animations: 'disabled',
    });
  } finally {
    await context.close();
  }
});

test('app sidebar chrome renders on-design', async ({ page }) => {
  await page.goto('/dashboard');
  const sidebar = page.getByRole('complementary');
  await expect(sidebar).toBeVisible({ timeout: 20_000 });
  await hideDevOverlay(page);
  await expect(sidebar).toHaveScreenshot('sidebar.png', {
    animations: 'disabled',
  });
});

test('restock board header + tabs render on-design', async ({ page }) => {
  await openRestock(page);
  // The heading streams in before the tabs on a cold compile — wait for the
  // tablist itself before asking for pixels (toHaveScreenshot's own wait is
  // only 5s).
  const tablist = page.getByRole('navigation', { name: 'Restock views' });
  await expect(tablist).toBeVisible({ timeout: 20_000 });
  // Drop the count badges before shooting. They are live engine output over the
  // shared QA org, and `.buy-tabs` is `inline-flex` + `align-self: flex-start`,
  // so it shrinks to its content — every badge is a width change, and a width
  // change is a SIZE mismatch that no `maxDiffPixelRatio` can absorb. Three
  // independent ways that fires, none of them about the design:
  //   - the digits differ in width, so "Shop 2" → "Shop 4" is a 1px wider nav;
  //   - each badge only renders above zero (`actionableCount`, `moveCount`), so
  //     a badge can vanish or appear outright;
  //   - Shop's badge turns red on `criticalCount`.
  // `mask` is the wrong tool — it paints over content after layout, leaving the
  // nav the same wrong width. Hiding them pins the shot to the three static
  // labels, which is what "tab vocabulary and above-the-fold chrome" means;
  // README.md likewise says to treat seeded quantities as a starting point
  // rather than an assertion target.
  await page.addStyleTag({ content: '.buy-tab-count { display: none !important; }' });
  await hideDevOverlay(page);
  await expect(tablist).toHaveScreenshot('restock-tabs.png', { animations: 'disabled' });
});
