/**
 * PM-643: on the real Home page, five or more cameras (and three) lay out three across
 * at desktop width, and no camera count makes any width scroll sideways.
 *
 * #970's width checks rendered tile markup outside `.pm-home`, so they never met its
 * 780px column, and three columns never showed in the product. This spec measures the
 * signed-in /dashboard itself: the shell, the sidebar, the main column's padding, the
 * frame and the 780px column are the real page's.
 *
 * Home reads its cameras on the server, so the camera count cannot be mocked from the
 * browser. `drawHomeCameraTiles` puts N live tiles into the real camera section and
 * marks the frame the way the page does for N cameras; the page's rule itself is unit
 * tested (`dashboard/__tests__`), and the hub's grid is held to the same rule.
 *
 * Layout assertions, not snapshots. Set HOME_CAMERA_GRID_SHOTS to a folder to also
 * save a screenshot per width and count for a person to look at; CI does not. Visual
 * baselines are made only by visual-baselines.yml.
 */
import { test, type Page } from '@playwright/test';
import { join } from 'node:path';
import {
  HOME_GRID_COUNTS,
  HOME_GRID_WIDTHS,
  drawHomeCameraTiles,
  expectHomeCameraRow,
  measureHomeCameraRow,
  saveHomeShot,
} from '../helpers/home-camera-grid';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

async function openHome(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
  await page.locator('.pm-home-frame #cameras').waitFor();
  await page.waitForLoadState('load');
  await page.evaluate(() => document.fonts.ready);
  // Let the camera hub hydrate before its section is redrawn.
  await page.waitForTimeout(1000);
}

async function maybeSaveShot(page: Page, file: string) {
  const dir = process.env.HOME_CAMERA_GRID_SHOTS;
  if (dir) await saveHomeShot(page, join(dir, file));
}

for (const width of HOME_GRID_WIDTHS) {
  test(`Home lays out 1–10 cameras at ${width}px without sideways scroll`, async ({ page }) => {
    await openHome(page, width);
    for (const count of HOME_GRID_COUNTS) {
      await test.step(`${count} cameras`, async () => {
        await drawHomeCameraTiles(page, count);
        expectHomeCameraRow(await measureHomeCameraRow(page), { width, count });
        await maybeSaveShot(page, `home-${count}-cameras-${width}.png`);
      });
    }
  });
}

test('dark mode keeps the wide camera row at desktop width', async ({ page }) => {
  await openHome(page, 1440);
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  for (const count of [3, 6, 9]) {
    await test.step(`${count} cameras`, async () => {
      await drawHomeCameraTiles(page, count);
      expectHomeCameraRow(await measureHomeCameraRow(page), { width: 1440, count });
      await maybeSaveShot(page, `home-${count}-cameras-1440-dark.png`);
    });
  }
});
