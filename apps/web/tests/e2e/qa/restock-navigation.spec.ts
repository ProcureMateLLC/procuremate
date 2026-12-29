import { test, expect } from '@playwright/test';

test.skip(process.env.QA_REQUIRE_LOCAL !== '1', 'Requires owned disposable Supabase');

test('Restock view changes commit without another server render and preserve browser history', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.name));
  await page.goto('/buy?filter=all&q=QA&focus=retained');
  const filter = page.getByRole('button', { name: 'Show items', exact: true });
  await expect(filter).toBeEnabled();
  const renders: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === '/buy' &&
      request.headers().rsc === '1' &&
      !request.headers()['next-router-prefetch']
    )
      renders.push(url.pathname);
  });
  await filter.click();
  await page.getByRole('option', { name: /^Buy again/ }).click();
  await expect(page).toHaveURL(/filter=again/);
  const scope = page.getByLabel('Purchase history scope');
  await expect(scope).toBeVisible();
  await scope.selectOption('buyer');
  await expect(page).toHaveURL(/repeat=mine/);
  await expect(scope).toHaveValue('buyer');
  await scope.selectOption('team');
  await expect(page).toHaveURL(/repeat=team/);
  await expect(scope).toHaveValue('team');
  await page.goBack();
  await expect(page).toHaveURL(/filter=all/);
  await expect(filter).toContainText('All');
  await expect(page.getByRole('searchbox', { name: 'Search items' })).toHaveValue('QA');
  await page.goForward();
  await expect(page).toHaveURL(/repeat=team/);
  await expect(scope).toHaveValue('team');

  await filter.click();
  await page.getByRole('option', { name: /^All/ }).click();
  await page.getByRole('searchbox', { name: 'Search items' }).fill('no-match-navigation-fixture');
  await expect(page).toHaveURL(/q=no-match-navigation-fixture/);
  await expect(page.getByText('No items match “no-match-navigation-fixture”')).toBeVisible();
  await page.getByRole('link', { name: 'Show all items', exact: true }).click();
  await expect(page.getByRole('searchbox', { name: 'Search items' })).toHaveValue('');
  expect(new URL(page.url()).searchParams.get('focus')).toBe('retained');
  expect(renders).toEqual([]);
  expect(errors).toEqual([]);
});
