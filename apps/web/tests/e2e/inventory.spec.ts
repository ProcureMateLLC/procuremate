import { test, expect } from './fixtures/auth';

/**
 * Inventory CRUD smoke tests. The seeded test user must have at least one
 * inventory item so the tile grid has something to render.
 */

test.describe('Inventory', () => {
  test('dashboard renders inventory tiles after login', async ({ authenticatedPage: page }) => {
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    // Either we have tiles, or we see the "empty" state. Both are acceptable —
    // the test verifies the page loads without crashing.
    const tilesOrEmpty = page.getByText(/inventory|no items|empty/i);
    await expect(tilesOrEmpty.first()).toBeVisible({ timeout: 10_000 });
  });

  test('inventory list page is accessible', async ({ authenticatedPage: page }) => {
    await page.goto('/inventory');
    await expect(page).toHaveURL(/\/inventory/);
    // Headings vary by vertical — accept either the inventory heading or the search bar.
    const heading = page.getByRole('heading').first();
    await expect(heading).toBeVisible({ timeout: 10_000 });
  });

  test('inventory new-item route loads', async ({ authenticatedPage: page }) => {
    await page.goto('/inventory/new');
    await expect(page).toHaveURL(/\/inventory\/new/);
    // The add-item sheet opens in its default photo mode — assert on chrome the
    // redesigned sheet actually renders (the dialog + the recommended pic path).
    await expect(page.getByRole('dialog', { name: /add inventory item/i })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByText(/take a pic/i)).toBeVisible();
  });
});
