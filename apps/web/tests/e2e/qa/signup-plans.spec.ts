import { expect, test } from '@playwright/test';

test.describe('public plan signup', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const { source, plan, name, width } of [
    { source: '/', plan: 'starter', name: 'Starter', width: 1440 },
    { source: '/pricing', plan: 'pro', name: 'Pro', width: 390 },
  ]) {
    test(`${source} carries ${name} through signup and sign-in at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(source);
      await expect(
        page.getByText('Full Marketplace / Restock access, vendor research, and savings tools'),
      ).toHaveCount(2);
      const trial = page.locator(`a[href="/signup?plan=${plan}"]`);
      await expect(trial).toHaveText(/Start free trial/);
      await trial.click();
      await expect(page).toHaveURL(new RegExp(`/signup\\?plan=${plan}$`));
      await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
      await expect(page.getByText(`You selected ${name}.`, { exact: false })).toBeVisible();
      await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
      await page.getByRole('link', { name: 'Sign in', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/login\\?plan=${plan}$`));
      await page.getByRole('link', { name: 'Create an account', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/signup\\?plan=${plan}$`));
    });
  }
});

test.describe('existing account plan review', () => {
  test.skip(process.env.QA_AUTH_READY !== '1', 'Requires the seeded QA admin session');

  test('opens plan options from the in-app account menu on a phone-sized screen', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.goto('/settings?tab=thresholds');
    await expect(page.getByRole('tab', { name: 'Stock rules' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    await page.getByRole('button', { name: /Open account menu for/ }).click();
    await page.getByRole('menuitem', { name: 'Billing & plan', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\?tab=billing$/, { timeout: 20_000 });
    await expect(page.locator('.pm-shell')).toHaveAttribute('data-nav', 'closed');
    await expect(page.getByRole('tab', { name: 'Billing', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.getByRole('button', { name: /Change plan or cameras|Add payment method/ }).click();
    await expect(page.getByRole('combobox', { name: 'Plan', exact: true })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: /renews automatically/ })).not.toBeChecked();
  });

  for (const plan of ['starter', 'pro']) {
    test(`pricing ${plan} opens billing review without starting a payment`, async ({ page }) => {
      const paymentWrites: string[] = [];
      page.on('request', (request) => {
        if (
          request.method() === 'POST' &&
          /\/api\/(stripe\/checkout|billing\/plan)/.test(request.url())
        ) {
          paymentWrites.push(request.url());
        }
      });
      await page.goto('/pricing');
      await page.locator(`a[href="/signup?plan=${plan}"]`).click();
      await expect(page).toHaveURL(new RegExp(`/settings\\?tab=billing&plan=${plan}$`), {
        timeout: 20_000,
      });
      await expect(page.getByRole('combobox', { name: 'Plan', exact: true })).toHaveValue(plan);
      await expect(page.getByRole('checkbox', { name: /renews automatically/ })).not.toBeChecked();
      expect(paymentWrites).toEqual([]);
    });
  }
});
