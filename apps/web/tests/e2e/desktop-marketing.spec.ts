import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

async function checkAccountNavigation(page: Page, width: number) {
  const header = page.locator('header');
  await expect(header.getByRole('link', { name: /download app/i })).toHaveCount(0);
  if (width <= 1080) await header.getByRole('button', { name: 'Open menu' }).click();
  const navigation = width <= 1080 ? page.locator('#nav-mobile-menu') : header;
  for (const [name, href] of [
    ['Sign in', '/login'],
    ['Start free trial', '/signup'],
    ['Desktop app', '/desktop'],
  ] as const) {
    const link = navigation.getByRole('link', { name, exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', href);
  }
  if (width <= 1080) {
    await page.keyboard.press('Escape');
    await expect(page.locator('#nav-mobile-menu')).toBeHidden();
  }
}

// Public pages only: no login, billing actions, or organization writes.
for (const width of [320, 768, 1024, 1440]) {
  test(`trial signup and desktop download navigation at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/');
    await page.evaluate(() => document.fonts.ready);

    const actions = page.locator('.hero-cta');
    const trialLink = actions.getByRole('link', { name: /start free trial/i });
    await expect(trialLink).toBeVisible();
    await expect(trialLink).toHaveAttribute('href', '/signup');
    const actionsBox = await actions.boundingBox();
    const linkBox = await page.locator('.hero-desktop-note').boundingBox();
    expect(actionsBox).not.toBeNull();
    expect(linkBox).not.toBeNull();
    expect(linkBox!.y).toBeGreaterThanOrEqual(actionsBox!.y + actionsBox!.height + 8);
    expect(Math.abs(linkBox!.x + linkBox!.width / 2 - width / 2)).toBeLessThan(3);
    await checkAccountNavigation(page, width);
    await testInfo.attach(`home-${width}`, {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    });

    await trialLink.click();
    await expect(page).toHaveURL(/\/signup$/);
    await expect(page.locator('input[type="email"]')).toBeVisible();
    await page.goto('/');
    if (width <= 1080)
      await page.locator('header').getByRole('button', { name: 'Open menu' }).click();
    const navigation = width <= 1080 ? page.locator('#nav-mobile-menu') : page.locator('header');
    await navigation.getByRole('link', { name: 'Desktop app', exact: true }).click();
    await expect(page).toHaveURL(/\/desktop$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('The whole supply room.');
    await page.evaluate(() => document.fonts.ready);
    // The navigation pointer can land over a download card after navigation.
    // Measure resting layout, not the card's intentional hover lift.
    await page.mouse.move(0, 0);
    await checkAccountNavigation(page, width);

    const cards = page.locator('.dl-card');
    await expect(cards).toHaveCount(2);
    for (const card of await cards.all()) await expect(card).toHaveCSS('transform', 'none');
    const boxes = [];
    for (const card of await cards.all()) {
      const cardBox = await card.boundingBox();
      const iconBox = await card.locator('.dl-card-glyph').boundingBox();
      expect(cardBox).not.toBeNull();
      expect(iconBox).not.toBeNull();
      expect(cardBox!.x).toBeGreaterThanOrEqual(0);
      expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(width);
      expect(
        Math.abs(iconBox!.x + iconBox!.width / 2 - (cardBox!.x + cardBox!.width / 2)),
      ).toBeLessThan(2);
      for (const action of await card.getByRole('link').all()) {
        const box = await action.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(cardBox!.x);
        expect(box!.x + box!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
      }
      boxes.push(cardBox!);
    }
    if (width > 760) {
      expect(Math.abs(boxes[0]!.y - boxes[1]!.y)).toBeLessThan(2);
      expect(Math.abs(boxes[0]!.height - boxes[1]!.height)).toBeLessThan(2);
    } else {
      expect(boxes[1]!.y).toBeGreaterThanOrEqual(boxes[0]!.y + boxes[0]!.height);
    }
    await expect(page.getByRole('link', { name: /open procuremate/i })).toHaveAttribute(
      'href',
      'procuremate://open?path=/dashboard',
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await testInfo.attach(`desktop-${width}`, {
      body: await page.screenshot({ fullPage: true, animations: 'disabled' }),
      contentType: 'image/png',
    });

    await page.getByRole('link', { name: /upgrading from mac version 1\.0\.0/i }).click();
    await expect(page).toHaveURL(/\/desktop\?legacy-mac=1#mac-v1-reinstall$/);
    await expect(page.locator('#mac-v1-reinstall')).toContainText('one-time manual reinstall');
    await expect(page.locator('#mac-v1-reinstall')).toContainText('pair this Mac');
    await expect(page.locator('#mac-v1-reinstall')).toContainText('Replace');

    if (width === 1440) {
      await page
        .locator('header')
        .getByRole('link', { name: 'Start free trial', exact: true })
        .click();
      await expect(page).toHaveURL(/\/signup$/);
      await expect(page.locator('input[type="email"]')).toBeVisible();
      await page.goto('/desktop');
      await page.locator('header').getByRole('link', { name: 'Sign in', exact: true }).click();
      await expect(page).toHaveURL(/\/login$/);
      await expect(page.locator('input[type="email"]')).toBeVisible();
    }
  });
}
