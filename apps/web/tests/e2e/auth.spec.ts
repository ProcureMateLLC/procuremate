import { expect, test } from '@playwright/test';

/**
 * Authentication path coverage. Runs against staging — assumes the seeded
 * test user (TEST_USER_EMAIL / TEST_USER_PASSWORD) exists and has at least
 * one organization.
 */

test.describe('Authentication', () => {
  test('login page renders', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: /sign in/i })).toBeVisible();
    await expect(page.getByLabel(/email/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /sign in/i })).toBeVisible();
  });

  test('invalid credentials show an error', async ({ page }) => {
    await page.goto('/login');
    await page.getByLabel(/email/i).fill('not-a-user@example.invalid');
    await page
      .getByLabel(/password/i)
      .first()
      .fill('wrong-password-1234');
    await page.getByRole('button', { name: /sign in/i }).click();
    // Supabase auth returns an error; the form surfaces it inline.
    await expect(page.getByText(/invalid|incorrect|wrong/i)).toBeVisible({ timeout: 10_000 });
  });

  test('unauthenticated /dashboard redirects to login', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/login(\?.*)?$/);
    await expect(page.url()).toContain('redirect=%2Fdashboard');
  });

  test('forgot password page renders + submits', async ({ page }) => {
    await page.goto('/forgot-password');
    await expect(page.getByRole('heading', { name: /reset your password/i })).toBeVisible();
    await page.getByLabel(/email/i).fill('not-a-user@example.invalid');
    await page.getByRole('button', { name: /send|reset/i }).click();
    // Either a success message or a Supabase error — we just confirm the form posts.
    await expect(page.getByText(/check your inbox|email/i)).toBeVisible({ timeout: 10_000 });
  });

  test('signup page renders', async ({ page }) => {
    await page.goto('/signup');
    await expect(page.getByRole('heading', { name: /sign up|create/i })).toBeVisible();
  });
});
