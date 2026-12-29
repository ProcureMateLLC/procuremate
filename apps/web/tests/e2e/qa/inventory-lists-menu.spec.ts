/**
 * PM-454: the Lists (import/export) panel used to hang from its trigger's right
 * edge, so on a phone — where the trigger sits near the LEFT edge inside the
 * "+" actions popover — it ran off the left side of the screen and most of it
 * was unreachable. Below 720px it is a bottom sheet now.
 *
 * Behavioural layout assertions, not snapshots, for the same reason as
 * camera-responsive.spec.ts: meaningful on any platform, cannot flake on font
 * rasterization.
 */
import { test, expect, devices } from '@playwright/test';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

const PHONE = devices['iPhone 14'].viewport!;

test('inventory actions wait for hydration, then one click opens the menu', async ({ page }) => {
  let releaseScripts!: () => void;
  const scriptsReady = new Promise<void>((resolve) => {
    releaseScripts = resolve;
  });
  let scriptHeld = false;
  await page.route('**/_next/static/**', async (route) => {
    if (route.request().resourceType() === 'script') {
      scriptHeld = true;
      await scriptsReady;
    }
    await route.continue();
  });
  await page.goto('/inventory', { waitUntil: 'commit' });
  const trigger = page.getByRole('button', { name: 'Inventory actions', exact: true });
  try {
    await expect.poll(() => scriptHeld).toBe(true);
    await expect(trigger).toBeDisabled();
  } finally {
    releaseScripts();
  }
  await trigger.click();
  await expect(page.getByRole('button', { name: 'Import or export', exact: true })).toBeVisible();
});

test.describe('Inventory lists menu on a phone', () => {
  test.use({ viewport: PHONE });

  test('every lists view stays fully on screen', async ({ page }) => {
    await page.goto('/inventory', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /inventory actions/i }).click();
    await page.getByRole('button', { name: /import or export/i }).click();

    const menu = page.getByRole('menu', { name: /inventory lists/i });
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(menuBox!.x).toBeGreaterThanOrEqual(0);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(PHONE.width);

    // The wide preview view was the worst offender (480px, right-anchored —
    // its left edge landed at negative x on every current iPhone width).
    await page.getByRole('menuitem', { name: /full inventory/i }).click();
    const preview = page.getByRole('dialog', { name: /inventory list/i });
    await expect(preview).toBeVisible();
    const previewBox = await preview.boundingBox();
    expect(previewBox).not.toBeNull();
    expect(previewBox!.x).toBeGreaterThanOrEqual(0);
    expect(previewBox!.x + previewBox!.width).toBeLessThanOrEqual(PHONE.width);
    // The download action — the thing users could not reach — is tappable.
    await expect(preview.getByRole('button', { name: /download csv/i })).toBeVisible();
  });

  test('the sheet closes from its backdrop', async ({ page }) => {
    await page.goto('/inventory', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /inventory actions/i }).click();
    await page.getByRole('button', { name: /import or export/i }).click();
    await expect(page.getByRole('menu', { name: /inventory lists/i })).toBeVisible();

    // Tap the dim layer above the sheet (top of the screen is backdrop).
    await page.locator('.inv-lists-backdrop').click({ position: { x: 10, y: 10 } });
    await expect(page.getByRole('menu', { name: /inventory lists/i })).not.toBeVisible();
  });
});

test.describe('Inventory lists menu on desktop', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('still behaves as an anchored dropdown', async ({ page }) => {
    await page.goto('/inventory', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /inventory actions/i }).click();
    await page.getByRole('button', { name: /import or export/i }).click();

    const menu = page.getByRole('menu', { name: /inventory lists/i });
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    // Anchored near its trigger, not pinned to the bottom of the screen.
    expect(menuBox!.y + menuBox!.height).toBeLessThan(880);
    expect(menuBox!.x).toBeGreaterThanOrEqual(0);
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(1440);
  });
});
