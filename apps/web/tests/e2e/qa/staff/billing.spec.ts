/**
 * Billing surfaces, staff role: a staff member cannot pay (the checkout route is
 * admin-only), so both surfaces must tell them who can — not mount a form that
 * would fail under them.
 */
import { test, expect } from '@playwright/test';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

test('/billing/locked tells staff to ask an owner or manager, with no payment form', async ({
  page,
}) => {
  await page.goto('/billing/locked');
  await expect(
    page.getByText(/An owner or manager of .* needs to add a payment method/),
  ).toBeVisible();
  await expect(page.locator('iframe[src*="checkout.stripe.com"]')).toHaveCount(0);
  // Next.js dev tools mount their own off-page `role="alert"` beside the app.
  // Scope this product assertion to the billing surface itself.
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
});

test('Settings → Billing explains staff cannot manage billing', async ({ page }) => {
  await page.goto('/settings?tab=billing');
  await expect(page.getByText(/You don’t have access to manage billing/)).toBeVisible({
    timeout: 15_000,
  });
});

test('POST /api/stripe/checkout is refused for staff', async ({ page }) => {
  const res = await page.request.post('/api/stripe/checkout', {
    data: { mode: 'hosted', acceptedDisclosure: true },
    headers: { 'content-type': 'application/json' },
  });
  expect(res.status()).toBe(403);
});
