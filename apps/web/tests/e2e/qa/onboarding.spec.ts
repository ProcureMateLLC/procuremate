import { legalConsentMetadata, LEGAL_CONSENT_VERSION } from '@procuremate/shared-types';
/**
 * Critical flow 1 (PM-354) and the PM-637 first-run acceptance: the signup
 * surface, then the two first-run journeys every real customer takes.
 *
 * (a) A one-location small business (a bagel shop on the Restaurant type) walks
 *     the whole form: business → one monitoring area → [COMMIT] → "Workspace
 *     created" → dashboard. On the way it proves the draft survives a reload with
 *     nothing written, that a retried confirm creates nothing, and that the next
 *     action matches this person's real camera offer.
 * (b) An assisted multi-site nursing home that sales already provisioned skips
 *     the form and keeps its buildings and rooms.
 *
 * Each journey uses a FRESH confirmed user minted via the admin API
 * (email-confirmation settings make UI signup outcomes environment-dependent),
 * in a fresh browser context with its own session cookie — NOT the qa-admin
 * storageState, whose org already finished onboarding. No network stubs are
 * used: organization creation, the trial decision and the dashboard render all
 * run against the QA environment.
 *
 * Cost: (a) makes the run's ONE creating confirm, which may open a live-mode
 * Stripe trial; (b) is provisioned directly, and its confirm returns before any
 * Stripe call. Cleanup: the run-unique orgs, their rows, the auth users AND the
 * Stripe customer/trial (a) opened are deleted in afterAll. The Stripe half is
 * load-bearing: against production this suite creates a REAL live-mode $250
 * trialing subscription per run, and deleting the org row alone orphans it.
 * (PR #627 — losing this guard lets QA runs orphan live Stripe trials.)
 *
 * Screenshots of each screen are attached to the test report (`first-run/…`),
 * which qa-nightly uploads on every run, for docs/qa/2026-10-22-first-run-onboarding.md.
 */
import {
  test,
  expect,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
} from '@playwright/test';
import Stripe from 'stripe';
import { qaServiceClient, sessionCookie, signIn, QA_PASSWORD } from '../helpers/qa-org';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);

const RUN = Date.now().toString(36);
const ONBOARD_EMAIL = `qa-onboard-${RUN}@procuremate-e2e.test`;
const ONBOARD_ORG = `QA Bagel Shop ${RUN}`;
const ASSISTED_EMAIL = `qa-assisted-${RUN}@procuremate-e2e.test`;
const ASSISTED_ORG = `QA Assisted Care ${RUN}`;
/** Sales provisioned two buildings, each with its own rooms. */
const ASSISTED_SITES: Record<string, string[]> = {
  'North Building': ['Main supply room', 'Medication room'],
  'South Building': ['Laundry room', 'Kitchen'],
};
let onboardUserId: string | null = null;
let assistedUserId: string | null = null;
let assistedOrgId: string | null = null;

test.afterAll(async () => {
  const sb = qaServiceClient();
  const { data: org } = await sb
    .from('organizations')
    .select('id, stripe_customer_id')
    .eq('name', ONBOARD_ORG)
    .maybeSingle();
  if (org?.id) await sb.from('organizations').delete().eq('id', org.id);
  if (onboardUserId) await sb.auth.admin.deleteUser(onboardUserId);
  // The assisted org never reached Stripe; its rows go with the org.
  if (assistedOrgId) await sb.from('organizations').delete().eq('id', assistedOrgId);
  if (assistedUserId) await sb.auth.admin.deleteUser(assistedUserId);
  // Deliberately AFTER the org delete: the webhook treats subscription events
  // for a missing org as a no-op, so the cancellation events this triggers
  // can't race the delete into retry-storm 500s.
  await cleanupStripeCustomer(org?.stripe_customer_id ?? null);
});

/**
 * Cancel the run's Stripe trial by deleting its throwaway customer (deleting a
 * customer cancels its subscriptions). Guarded twice: skipped without the
 * cleanup key, and refuses any customer whose email is not this run's
 * unique @procuremate-e2e.test address — it can never touch a real customer.
 */
async function cleanupStripeCustomer(customerId: string | null) {
  if (!customerId) return;
  const key = process.env.STRIPE_QA_CLEANUP_KEY;
  if (!key) {
    console.warn(
      `[qa-onboarding] STRIPE_QA_CLEANUP_KEY not set — Stripe customer ${customerId} and its trialing subscription were left behind`,
    );
    return;
  }
  const stripe = new Stripe(key);
  const customer = await stripe.customers.retrieve(customerId);
  if ('deleted' in customer && customer.deleted) return;
  if (customer.email !== ONBOARD_EMAIL) {
    throw new Error(
      `[qa-onboarding] refusing to delete Stripe customer ${customerId}: its email is not this run's ${ONBOARD_EMAIL}`,
    );
  }
  await stripe.customers.del(customerId);
}

/** A fresh confirmed user (admin API) with legal consent recorded, as at signup. */
async function createConfirmedUser(email: string): Promise<string> {
  const created = await qaServiceClient().auth.admin.createUser({
    email,
    password: QA_PASSWORD,
    email_confirm: true,
    user_metadata: legalConsentMetadata(LEGAL_CONSENT_VERSION, new Date().toISOString()),
  });
  if (created.error || !created.data.user) {
    throw new Error(`user create failed for ${email}: ${created.error?.message}`);
  }
  return created.data.user.id;
}

/** A clean browser context signed in as `email`, on the app's own origin. */
async function signedInPage(
  browser: Browser,
  email: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const cookie = sessionCookie(await signIn(email, QA_PASSWORD));
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto('/');
  const origin = new URL(page.url()).origin;
  await context.addCookies([
    {
      name: cookie.name,
      value: cookie.value,
      url: origin,
      httpOnly: false,
      secure: origin.startsWith('https'),
      sameSite: 'Lax',
    },
  ]);
  return { context, page };
}

/** Attach a full-page screenshot to the report under `first-run/<name>`. */
async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await testInfo.attach(`first-run/${name}`, {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  });
}

async function structureOf(orgId: string): Promise<{ locations: string[]; rooms: string[] }> {
  const sb = qaServiceClient();
  const [locations, rooms] = await Promise.all([
    sb.from('locations').select('name').eq('organization_id', orgId),
    sb.from('rooms').select('name').eq('organization_id', orgId),
  ]);
  if (locations.error) throw new Error(`locations read failed: ${locations.error.message}`);
  if (rooms.error) throw new Error(`rooms read failed: ${rooms.error.message}`);
  return {
    locations: (locations.data ?? []).map((row) => row.name as string).sort(),
    rooms: (rooms.data ?? []).map((row) => row.name as string).sort(),
  };
}

test('signup page renders its form', async ({ browser }) => {
  // Explicitly unauthenticated — newContext() would inherit qa-admin's session.
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  try {
    await page.goto('/signup');
    // Generous first-assert timeout: dev-server compile-on-demand can make the
    // first hit of a route slow, locally and in CI's self-booted app.
    await expect(page.getByLabel('Email')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /create account/i })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('a one-location bagel shop resumes its draft, commits once and reaches a truthful dashboard', async ({
  browser,
}, testInfo) => {
  const sb = qaServiceClient();
  onboardUserId = await createConfirmedUser(ONBOARD_EMAIL);
  const { context, page } = await signedInPage(browser, ONBOARD_EMAIL);
  try {
    await page.goto('/onboarding');
    await expect(page.getByText('Tell us about your business')).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Restaurant' }).click();
    await page.getByLabel('Business name').fill(ONBOARD_ORG);
    await shot(page, testInfo, '01-business');

    // Nothing is written before the rooms step's Continue: the choice lives in
    // this tab's draft, so a reload resumes it and no workspace exists yet.
    const draftKey = `pm-onboarding:${onboardUserId}`;
    await expect
      .poll(() => page.evaluate((key) => sessionStorage.getItem(key) ?? '', draftKey))
      .toContain(ONBOARD_ORG);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Restaurant' })).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 20_000 },
    );
    await expect(page.getByLabel('Business name')).toHaveValue(ONBOARD_ORG);
    const early = await sb.from('organizations').select('id').eq('name', ONBOARD_ORG);
    expect(early.error).toBeNull();
    expect(early.data ?? []).toHaveLength(0);
    await page.getByRole('button', { name: 'Continue' }).click();

    // Customers pick one area instead of navigating a compulsory building list.
    await expect(page.getByText('Choose your first stock area')).toBeVisible();
    await page.getByRole('button', { name: 'Dry storage' }).click();
    await shot(page, testInfo, '02-first-area');
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByText('Workspace created')).toBeVisible({ timeout: 20_000 });
    // The camera step follows this person's real setup verdict (PM-640), which
    // depends on the rollout switch and the published Desktop; the trial camera
    // itself is true in every case. Whatever the state, there is a next action.
    await expect(page.getByText(/Your trial includes one camera/)).toBeVisible();
    const connect = page.getByRole('link', { name: 'Connect your first camera' });
    const email = page.getByRole('link', { name: 'Email ProcureMate' });
    const products = page.getByRole('button', { name: 'Add your first products' });
    await expect(connect.or(email)).toBeVisible();
    await expect(products).toBeVisible();
    if (await connect.isVisible()) {
      // Setup is open for this person: the camera leads, products follow.
      await expect(connect).toHaveAttribute('href', '/camera/connect');
      await expect(products).not.toHaveClass(/bg-aqua/);
    } else {
      // Setup is not switched on for them (or Desktop can't take a trial camera
      // yet): one email action, and products are the main step.
      await expect(email).toHaveAttribute('href', /^mailto:support@procuremateai\.com/);
      await expect(products).toHaveClass(/bg-aqua/);
    }
    await shot(page, testInfo, '03-workspace-created');

    // One workspace, one location named after the business, one area.
    const { data: org, error } = await sb
      .from('organizations')
      .select('id')
      .eq('name', ONBOARD_ORG)
      .single();
    if (error || !org) throw new Error(`the onboarded org is missing: ${error?.message}`);
    const created = await structureOf(org.id as string);
    expect(created).toEqual({ locations: [ONBOARD_ORG], rooms: ['Dry storage'] });

    // A retried confirm (a double click, a lost response) creates nothing.
    const retry = await page.request.post('/api/onboarding/confirm', {
      data: {
        facilityName: ONBOARD_ORG,
        facilityTypeId: 'restaurant',
        buildings: [{ name: ONBOARD_ORG, rooms: ['Dry storage'] }],
      },
    });
    expect(retry.ok()).toBeTruthy();
    // PM-638 hands the retry the rooms that already exist (so a lost response
    // still reaches the item step); what matters here is that nothing new exists.
    expect(await retry.json()).toMatchObject({
      ok: true,
      data: { organizationId: org.id, failedBuildings: [] },
    });
    expect(await structureOf(org.id as string)).toEqual(created);

    await page.getByRole('link', { name: 'Go to dashboard' }).click();
    // Inventory targets are optional; no tracked items is not "fully stocked".
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
    await expect(page.getByText(ONBOARD_ORG).first()).toBeVisible({ timeout: 15_000 });
    // The next step is stocking: the "Add your first items" card, or once
    // PM-639's resume card ships, "Rooms still to stock" for the room that has no
    // items yet. Exactly one of the two headings renders; matching the heading
    // role keeps the hero subtitle ("…add your first items…") out of it.
    await expect(
      page.getByRole('heading', { name: /^(Add your first items|Rooms still to stock)$/ }),
    ).toBeVisible();
    await expect(page.getByText(/All rooms stocked/i)).not.toBeVisible();
    await shot(page, testInfo, '04-dashboard');

    // Finished setup never reopens the form.
    await page.goto('/onboarding');
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
  } finally {
    await context.close();
  }
});

test('an assisted multi-site nursing home skips the form and keeps its buildings', async ({
  browser,
}, testInfo) => {
  const sb = qaServiceClient();
  assistedUserId = await createConfirmedUser(ASSISTED_EMAIL);

  // Sales provisioned the workspace directly: no confirm call, so no Stripe.
  // Its onboarding flag is still the default ('org_created'), as an assisted
  // workspace's is until its owner first signs in.
  const org = await sb
    .from('organizations')
    .insert({
      name: ASSISTED_ORG,
      vertical: 'nursing_home',
      vertical_subtype: 'Nursing home / LTC',
    })
    .select('id, onboarding_status')
    .single();
  if (org.error || !org.data) throw new Error(`assisted org insert failed: ${org.error?.message}`);
  const orgId = org.data.id as string;
  assistedOrgId = orgId;
  expect(org.data.onboarding_status).not.toBe('complete');
  const owner = await sb
    .from('users')
    .upsert(
      { id: assistedUserId, organization_id: orgId, email: ASSISTED_EMAIL, role: 'owner' },
      { onConflict: 'id' },
    );
  if (owner.error) throw new Error(`assisted owner upsert failed: ${owner.error.message}`);
  for (const [building, rooms] of Object.entries(ASSISTED_SITES)) {
    const location = await sb
      .from('locations')
      .insert({ organization_id: orgId, name: building })
      .select('id')
      .single();
    if (location.error || !location.data) {
      throw new Error(`assisted building insert failed: ${location.error?.message}`);
    }
    const inserted = await sb.from('rooms').insert(
      rooms.map((name) => ({
        organization_id: orgId,
        location_id: location.data.id as string,
        name,
      })),
    );
    if (inserted.error) throw new Error(`assisted rooms insert failed: ${inserted.error.message}`);
  }
  const provisioned = await structureOf(orgId);
  expect(provisioned).toEqual({
    locations: Object.keys(ASSISTED_SITES).sort(),
    rooms: Object.values(ASSISTED_SITES).flat().sort(),
  });

  const { context, page } = await signedInPage(browser, ASSISTED_EMAIL);
  try {
    // A workspace that already has rooms never sees the first-run form.
    await page.goto('/onboarding');
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
    await expect(page.getByText(ASSISTED_ORG).first()).toBeVisible({ timeout: 15_000 });
    await shot(page, testInfo, '05-assisted-dashboard');

    // Even a confirm aimed at it (an old tab, a retry) changes nothing.
    const confirm = await page.request.post('/api/onboarding/confirm', {
      data: {
        facilityName: ASSISTED_ORG,
        facilityTypeId: 'nursing_home_ltc',
        buildings: [{ name: 'Main building', rooms: ['Main supply room'] }],
      },
    });
    expect(confirm.ok()).toBeTruthy();
    // It may list the workspace's existing rooms (PM-638); it never adds any.
    expect(await confirm.json()).toMatchObject({
      ok: true,
      data: { organizationId: orgId, failedBuildings: [] },
    });
    expect(await structureOf(orgId)).toEqual(provisioned);

    // Both buildings and their rooms are there to work with.
    await page.goto('/inventory?view=room');
    for (const [building, rooms] of Object.entries(ASSISTED_SITES)) {
      await expect(page.getByText(building).first()).toBeVisible({ timeout: 20_000 });
      for (const room of rooms) await expect(page.getByText(room).first()).toBeVisible();
    }
    await shot(page, testInfo, '06-assisted-rooms');
  } finally {
    await context.close();
  }
});
