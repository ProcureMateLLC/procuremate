/**
 * Foundations smoke, staff role (PM-353): the qa-staff storageState is a real
 * staff session in the same seeded org.
 */
import { test, expect } from '@playwright/test';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

test('storageState staff session lands on the dashboard, not /login', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/dashboard/);
});
