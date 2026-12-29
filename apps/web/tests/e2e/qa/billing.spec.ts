/**
 * Billing surfaces, admin session (PM-423 follow-up): the paywall and the
 * Settings → Billing pane must always offer a way to pay — never a dead end.
 *
 * Runs against a real deployment with the seeded QA org: creating a Checkout
 * session is harmless (nothing is charged until a card is entered; sessions
 * expire in 24h) and is exactly what caught nothing on 2026-08-16, when
 * /api/stripe/checkout 500'd for two days. So the first test hits that route
 * directly, and the UI tests assert that a payment form OR Stripe's hosted page
 * appears — and that no error is shown to the user.
 */
import { test, expect, type Page } from '@playwright/test';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

// Local dev needs its Stripe key to serve Checkout. An explicitly configured
// remote target owns that key on its server; the QA runner must not need a copy.
// Remote misconfiguration should fail these probes instead of silently skipping.
test.skip(
  !process.env.PLAYWRIGHT_BASE_URL && !process.env.STRIPE_SECRET_KEY,
  'Local Stripe is not configured (set STRIPE_SECRET_KEY or target a configured remote deployment with PLAYWRIGHT_BASE_URL)',
);

const CHECKOUT_BUTTON = /Add payment method|Update payment & reactivate|Reactivate subscription/;
const PORTAL_BUTTON = /Manage subscription|Manage billing/;
// The production trace includes Next's empty route announcer (role="alert")
// outside the payment UI. Exclude only that exact framework node; real alerts
// anywhere in the application must still fail these payment checks.
const PAYMENT_ERROR_ALERTS = '[role="alert"]:not(#__next-route-announcer__)';

// The consent body the panel itself sends (PM-394): the route refuses a session
// without it, so the API probes must carry it too.
const CHECKOUT_BODY = {
  acceptedDisclosure: true,
  disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
  plan: 'starter',
  extraCameras: 0,
} as const;

/**
 * Tick the auto-renewal consent box (PM-394) — the payment form is not mounted
 * until it is — then wait for the in-page Stripe form (an iframe on
 * checkout.stripe.com) OR the hosted redirect.
 */
async function acceptTermsAndExpectPaymentSurface(page: Page): Promise<void> {
  // Explicitly choose Starter ($250) without changing the Pro QA org's saved
  // entitlement. No payment is completed, so parallel camera/Buy tests stay Pro.
  const plan = page.getByRole('combobox', { name: 'Plan', exact: true });
  await expect(plan).toBeVisible({ timeout: 15_000 });
  await plan.selectOption('starter');
  await expect(page.getByText('$250/month', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: 'Additional cameras' })).toHaveCount(0);
  const consent = page.getByRole('checkbox', { name: /renews automatically/i });
  await expect(consent).toBeVisible({ timeout: 15_000 });
  await consent.check();

  const embedded = page.locator(
    'iframe[src*="checkout.stripe.com"], iframe[name*="embedded-checkout"]',
  );
  await expect
    .poll(
      async () => {
        if (page.url().startsWith('https://checkout.stripe.com/')) return 'hosted';
        if ((await embedded.count()) > 0) return 'embedded';
        return 'none';
      },
      {
        timeout: 30_000,
        message: 'neither the embedded card form nor the hosted checkout appeared',
      },
    )
    .not.toBe('none');
}

test('POST /api/stripe/checkout (hosted) creates a session — the API version contract holds in this deployment', async ({
  page,
}) => {
  // Same-origin call with the storageState cookies; no Origin header → the CSRF
  // guard treats it as a non-browser client, which is fine for a GET-like probe.
  const res = await page.request.post('/api/stripe/checkout', {
    data: { mode: 'hosted', ...CHECKOUT_BODY },
    headers: { 'content-type': 'application/json' },
  });
  expect(res.status(), await res.text()).toBe(200);
  const body = (await res.json()) as { ok: boolean; data?: { url?: string } };
  expect(body.ok).toBe(true);
  expect(body.data?.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
});

test('POST /api/stripe/checkout (embedded) returns a client secret', async ({ page }) => {
  const res = await page.request.post('/api/stripe/checkout', {
    data: { mode: 'embedded', ...CHECKOUT_BODY },
    headers: { 'content-type': 'application/json' },
  });
  expect(res.status(), await res.text()).toBe(200);
  const body = (await res.json()) as { ok: boolean; data?: { clientSecret?: string } };
  expect(body.data?.clientSecret).toMatch(/^cs_/);
});

test('Settings → Billing shows the plan and exactly one primary billing action', async ({
  page,
}) => {
  await page.goto('/settings?tab=billing');
  // The stable full-feature QA organization is Pro with its one included camera.
  await expect(page.getByText('$500/month', { exact: true }).first()).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText(/Unlimited rooms, buildings and users/)).toBeVisible();
  const checkout = page.getByRole('button', { name: CHECKOUT_BUTTON });
  const portal = page.getByRole('button', { name: PORTAL_BUTTON });
  // Whatever the org's state, an admin always has a next step.
  await expect.poll(async () => (await checkout.count()) + (await portal.count())).toBe(1);
  await expect(page.locator(PAYMENT_ERROR_ALERTS)).toHaveCount(0);
});

test('Settings → Billing → checkout button opens a working payment form (or hosted checkout)', async ({
  page,
}) => {
  await page.goto('/settings?tab=billing');
  const checkout = page.getByRole('button', { name: CHECKOUT_BUTTON });
  test.skip(
    (await checkout.count()) === 0,
    'QA org already has a card / active sub — the pane offers the portal, not the checkout',
  );
  await checkout.first().click();
  await expect(page.getByRole('heading', { name: 'Add payment method' })).toBeVisible();
  await acceptTermsAndExpectPaymentSurface(page);
  if (!page.url().startsWith('https://checkout.stripe.com/')) {
    await expect(page.locator(PAYMENT_ERROR_ALERTS)).toHaveCount(0);
  }
});

test('/billing/locked (the paywall) renders a payment form for an admin, never a bare error', async ({
  page,
}) => {
  await page.goto('/billing/locked');
  await expect(
    page.getByRole('heading', {
      name: /free trial has ended|payment didn’t go through|subscription has ended/,
    }),
  ).toBeVisible();
  await expect(page.getByText(/Add a payment method to keep using ProcureMate/)).toBeVisible();
  await acceptTermsAndExpectPaymentSurface(page);
  if (!page.url().startsWith('https://checkout.stripe.com/')) {
    await expect(page.locator(PAYMENT_ERROR_ALERTS)).toHaveCount(0);
  }
});

test('/billing/success routes an unlocked workspace on to the dashboard', async ({ page }) => {
  await page.goto('/billing/success');
  await expect(page.getByRole('heading', { name: /Card saved|Payment received/ })).toBeVisible();
  // The QA org is not locked, so the lock probe clears immediately.
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 30_000 });
});
