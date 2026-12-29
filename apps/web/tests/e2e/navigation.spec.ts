import { expect, test } from '@playwright/test';

/**
 * Navigation guards — confirm marketing and product surfaces are correctly
 * wired in the web (not Electron) context. The Electron-specific guard is
 * verified by the desktop app's main-process tests, not here.
 */

test.describe('Navigation (web)', () => {
  test('marketing homepage renders', async ({ page }) => {
    await page.goto('/');
    // Hero copy or a major CTA — whichever is more stable per the design.
    const heroOrCta = page.getByText(/supply room|start free|see how it works/i);
    await expect(heroOrCta.first()).toBeVisible({ timeout: 10_000 });
  });

  test('pricing page renders', async ({ page }) => {
    await page.goto('/pricing');
    await expect(page).toHaveURL(/\/pricing/);
    await expect(page.getByRole('heading').first()).toBeVisible();
  });

  test('logo links to home on the web', async ({ page }) => {
    await page.goto('/login');
    // The BrandHomeLink defaults to "/" on web (Electron switches it to /dashboard).
    const logoLink = page.locator('a').filter({ has: page.locator('img[alt*="ProcureMate"]') });
    await expect(logoLink.first()).toHaveAttribute('href', '/');
  });

  test('health endpoint returns 200', async ({ request }) => {
    const res = await request.get('/api/health');
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { status: string; checks?: { database?: { ok: boolean } } };
    expect(body.status).toBe('ok');
  });
});
