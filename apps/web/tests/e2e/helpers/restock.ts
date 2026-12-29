import { expect, type Page } from '@playwright/test';

/** A customer shopping acceptance run must fail when Restock is withheld. */
export async function openRestock(page: Page): Promise<void> {
  await page.goto('/buy');
  await expect(page.getByRole('heading', { name: 'Restock', exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByRole('heading', { name: /restock is coming soon/i })).toHaveCount(0);
  await expect(page.getByRole('searchbox', { name: 'Search items' })).toBeVisible();
}
