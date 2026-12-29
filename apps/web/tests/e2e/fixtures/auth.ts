import { test as base, expect, type Page } from '@playwright/test';

/**
 * Shared Playwright fixture: any test that pulls `authenticatedPage` gets a
 * page that has signed in as the seeded test user before the test body runs.
 *
 * Required env vars (set as GitHub secrets `TEST_USER_EMAIL` /
 * `TEST_USER_PASSWORD`, surfaced through the CI job):
 *
 *   TEST_USER_EMAIL
 *   TEST_USER_PASSWORD
 *
 * The test user must exist in the staging Supabase project with at least one
 * organization and an `inventory_items` row so dashboard / inventory tests
 * have something to render against.
 */

type AuthFixtures = {
  authenticatedPage: Page;
};

export const test = base.extend<AuthFixtures>({
  authenticatedPage: async ({ page }, use) => {
    const email = process.env.TEST_USER_EMAIL;
    const password = process.env.TEST_USER_PASSWORD;
    if (!email || !password) {
      throw new Error(
        'TEST_USER_EMAIL and TEST_USER_PASSWORD must be set to run authenticated E2E tests',
      );
    }

    await page.goto('/login');
    await page.getByLabel(/email/i).fill(email);
    await page
      .getByLabel(/password/i)
      .first()
      .fill(password);
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL(/\/(dashboard|onboarding|setup)/, { timeout: 15_000 });

    await use(page);
  },
});

export { expect };
