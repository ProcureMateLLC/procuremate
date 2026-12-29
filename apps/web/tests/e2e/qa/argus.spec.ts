/**
 * Argus (Mate AI) golden paths on the QA rails (PM-353): the `/api/chat/turn`
 * tool loop, the proposal card's confirm / cancel / denied receipts, and the
 * chat surface's rendering — all driven by the scripted provider rather than
 * the real model. `lib/chat/anthropic-stream.ts` re-reads its fixture file on
 * every call, so each test drops its own script into the path that
 * `playwright.config.ts` wires into the dev server as `CHAT_TEST_SCRIPT_PATH`.
 *
 * Ported from the legacy `chat-panel` / `mate-day-2` suites (same tests, same
 * assertions). Those minted a throwaway org and auth user per test in the
 * target project and flipped the GLOBAL `role_capabilities` table, which is
 * why the chromium project they lived in never ran in CI. Here everything is
 * the stable QA org: rows are named per run and deleted in afterAll, and the
 * capability-denial test changes only the QA admin's own `users.role`.
 */
import { test, expect, type Locator, type Page } from '@playwright/test';
import { writeFileSync, mkdirSync, unlinkSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  createQaCamera,
  createQaReorderProposal,
  deleteQaCameras,
  deleteQaInvitationsByEmail,
  deleteQaItemsByName,
  deleteQaReorderProposals,
  deleteQaRoomsByName,
  ensureQaItem,
  qaOrgId,
  qaServiceClient,
  setQaOrgDailyVolume,
  QA_ADMIN_EMAIL,
} from '../helpers/qa-org';

test.skip(
  process.env.QA_AUTH_READY !== '1',
  'QA auth not configured (missing Supabase credentials in this environment)',
);
// The scripted harness only exists behind the local dev server; against a
// deployed target (the nightly run hits production) these turns would call
// the real model. CI's qa mode passes an EMPTY PLAYWRIGHT_BASE_URL, so it runs.
test.skip(
  Boolean(process.env.PLAYWRIGHT_BASE_URL),
  'scripted Argus harness needs the local dev server (CHAT_TEST_SCRIPT_PATH)',
);

// Playwright loads specs as CJS, so `__dirname` is the node-CJS global.
const FIXTURE_PATH = join(__dirname, '../fixtures/chat/_runtime/active.json');

function setFixture(blocks: Record<string, unknown>[]): void {
  mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
  // The dev server survives a Playwright retry. Its scripted provider resets
  // only when file contents change; identical responses otherwise stay exhausted.
  const responses = blocks.map((block) => ({ ...block, id: `qa_${randomUUID()}` }));
  writeFileSync(FIXTURE_PATH, JSON.stringify(responses, null, 2));
}

function clearFixture(): void {
  if (existsSync(FIXTURE_PATH)) unlinkSync(FIXTURE_PATH);
}

const RUN = Date.now().toString(36);
// "Bandages" stays in the name: the card-heading assertions match on it.
const ITEM_NAME = `QA Argus Bandages ${RUN}`;
const VENDOR_NAME = `QA Argus Vendor ${RUN}`;
// Same reserved domain as the QA accounts, so the invite email can never land.
const INVITE_EMAIL = `qa-argus-${RUN}@procuremate-e2e.test`;
// add-room title-cases what it stores ("Qa Argus Room …"), so every lookup by
// this name — the card headings, the receipt, the rooms row — is case-insensitive.
const ROOM_NAME = `QA Argus Room ${RUN}`;
// Test 11 soft-removes this row and has Argus put it back. "Gauze" is chosen
// so the name matches NO line in the `other` par library (Gloves, Paper towels,
// Hand sanitizer, Trash bags) — an item of test 11's cannot skew test 12's
// preview. Its quantity is what the restore card and the receipt both quote.
const RESTORE_ITEM_NAME = `QA Argus Gauze ${RUN}`;
const RESTORE_QUANTITY = 7;
const RESTORE_REASON = 'QA Argus restore path';
// Test 12's one target-less row. "Gloves" in the name IS load-bearing:
// `planParSeeding` matches a coefficient line when every token of the line's
// name appears in the item's, and the `other` library (the QA org's vertical)
// opens with a "Gloves" line — so this is the row the preview can size.
const UNTRACKED_ITEM_NAME = `QA Argus Untracked Gloves ${RUN}`;
// Enough on hand that the line's facility par splits a positive share onto this
// product (allocatePar gives a zero-stock product zero when a sibling has any).
const UNTRACKED_QUANTITY = 40;
/** People served per day, lent to the org for test 12 and taken back after. */
const QA_DAILY_VOLUME = 100;
// Tests 13 and 14 watch a room of their own. A camera is NAMED after its room
// (`cameraDisplayName` ignores the stored label), so this string is what Argus
// reads back for it. The baseline QA Pantry is left camera-free so a camera of
// this run's cannot show up on another spec's room.
const CAMERA_ROOM_NAME = `QA Argus Stock Bay ${RUN}`;
/** Test 14's one queued question, in the plain-language the review screen asks. */
const CAMERA_QUESTION_NOTE =
  'Something changed on this shelf and the camera needs one quick answer.';
// Tests 15 and 16 each decide a target-level suggestion on a row of their own,
// so neither card's "Current target" depends on whether the other test ran.
const ACCEPT_TARGET_ITEM_NAME = `QA Argus Thermometers ${RUN}`;
const REJECT_TARGET_ITEM_NAME = `QA Argus Ice Packs ${RUN}`;
/** The operator target both rows start at — each card's "Current target" row. */
const TARGET_BEFORE = 5;
/**
 * The suggestion both tests raise, in the basis shape `lib/buy-agent/engine.ts`
 * records. 1.5 a day over a 7-day lead time is what `proposeReorderThreshold`
 * sizes as ceil(1.5 × 7 × 1.5) = 16, so the number and its reason agree the way
 * a real sweep's do.
 */
const TARGET_BASIS = { burnRatePerDay: 1.5, leadDays: 7, source: 'engine v1' };
const TARGET_SUGGESTED = 16;
/** `describeThresholdBasis` for that basis — the Inventory modal's own sentence. */
const TARGET_REASON = 'Based on 1.50 units/day × 7-day lead time + 50% safety buffer';

// Everything a test creates beyond the QA baseline, for afterAll.
const created = {
  vendorIds: [] as string[],
  recIds: [] as string[],
  invoiceIds: [] as string[],
  threadIds: [] as string[],
  cameraIds: [] as string[],
  proposalIds: [] as string[],
};

let orgId = '';
let itemId = '';
let vendorId = '';
// Set by test 8 once its confirm has really created the room; test 9 needs it.
let createdRoomId = '';
// Set by tests 11 and 12 when they seed their own row (both are deleted by
// name in afterAll, removed or not).
let restoreItemId = '';
let untrackedItemId = '';
// Test 12 lends the org a usage volume; these carry the baseline back.
let dailyVolumeBorrowed = false;
let priorDailyVolume: number | null = null;
// Set by test 13 when it seeds the run's camera and the room it watches; test
// 14 hangs its queued question off the same camera (`inference_results` has a
// NOT NULL camera_id, so a question cannot exist without one).
let cameraId = '';
let cameraRoomId = '';
// Set by test 15 when it seeds the row whose target its confirm really changes;
// afterAll puts TARGET_BEFORE back on it.
let acceptTargetItemId = '';

test.beforeAll(async () => {
  const sb = qaServiceClient();
  orgId = await qaOrgId(sb);
  // The thread list returns the newest 50 and sorts a thread with no messages
  // last, so once the QA admin holds 50 old conversations the thread each test
  // seeds falls off it and /ai reopens an old one — every test then piles its
  // card into one shared thread and trips over the last test's receipt. Clear
  // what earlier runs left; anything under an hour old may be a concurrent run's.
  const { data: admin, error: adminError } = await sb
    .from('users')
    .select('id')
    .eq('email', QA_ADMIN_EMAIL)
    .single();
  if (adminError || !admin) throw adminError ?? new Error('QA admin user row missing');
  const { error: staleError } = await sb
    .from('chat_threads')
    .delete()
    .eq('organization_id', orgId)
    .eq('created_by', admin.id)
    .lt('created_at', new Date(Date.now() - 60 * 60_000).toISOString());
  if (staleError) throw staleError;
  itemId = await ensureQaItem(ITEM_NAME, 10, 5);
  const { data: vendor, error } = await sb
    .from('vendors')
    .insert({ organization_id: orgId, name: VENDOR_NAME })
    .select('id')
    .single();
  if (error || !vendor) throw error ?? new Error('vendor insert returned no row');
  vendorId = vendor.id as string;
  created.vendorIds.push(vendorId);
});

test.afterAll(async () => {
  clearFixture();
  const sb = qaServiceClient();
  // Belt and braces for test 5: whatever happened, the QA admin is an owner again.
  await sb.from('users').update({ role: 'owner' }).eq('email', QA_ADMIN_EMAIL);
  // FK order: recs reference the vendor and the item; threads cascade to messages.
  if (created.recIds.length) await sb.from('recommendations').delete().in('id', created.recIds);
  if (created.vendorIds.length) await sb.from('vendors').delete().in('id', created.vendorIds);
  if (created.invoiceIds.length) await sb.from('invoices').delete().in('id', created.invoiceIds);
  // Test 12 borrows the org's usage volume (the QA baseline carries none); put
  // whatever was on file back, whether or not the test reached its card.
  if (dailyVolumeBorrowed) await setQaOrgDailyVolume(priorDailyVolume);
  // Tests 15/16: test 15's row gets its operator target back first —
  // deleteQaItemsByName never checks its result, so a refused delete must still
  // leave the row at baseline — then both suggestions go, before their rows.
  if (acceptTargetItemId) {
    await sb
      .from('inventory_items')
      .update({ reorder_point: TARGET_BEFORE })
      .eq('organization_id', orgId)
      .eq('id', acceptTargetItemId);
  }
  await deleteQaReorderProposals(created.proposalIds);
  // Test 11's row may still be soft-removed if it never got to confirm —
  // deleteQaItemsByName matches on the name alone, so either state is cleaned.
  await deleteQaItemsByName([
    ITEM_NAME,
    RESTORE_ITEM_NAME,
    UNTRACKED_ITEM_NAME,
    ACCEPT_TARGET_ITEM_NAME,
    REJECT_TARGET_ITEM_NAME,
  ]);
  await deleteQaInvitationsByEmail([INVITE_EMAIL]);
  // Tests 13/14, in the only order the guards allow: the camera's detection
  // rows (test 14's queued question, discarded or not) go with the camera, and
  // the camera goes before its room — `cameras.room_id` pins the room, and
  // `guard_room_pending_inference` holds a room whose detections still wait.
  await deleteQaCameras(created.cameraIds);
  // Test 9 removes the room test 8 added; this catches it whenever 9 never ran,
  // and takes test 13's camera room with it.
  await deleteQaRoomsByName([ROOM_NAME, CAMERA_ROOM_NAME]);
  if (created.threadIds.length) await sb.from('chat_threads').delete().in('id', created.threadIds);
});

test.beforeEach(() => {
  clearFixture();
});

/** A fresh active rec for the run's item + vendor (snoozing consumes one). */
async function seedRec(): Promise<string> {
  const { data: rec, error } = await qaServiceClient()
    .from('recommendations')
    .insert({
      organization_id: orgId,
      inventory_item_id: itemId,
      suggested_vendor_id: vendorId,
      suggested_unit_price: 5.0,
      suggested_landed_cost: 6.0,
      kind: 'exact_match',
      why: 'cheaper',
      est_annual_savings: 1200,
    })
    .select('id')
    .single();
  if (error || !rec) throw error ?? new Error('recommendation insert returned no row');
  created.recIds.push(rec.id as string);
  return rec.id as string;
}

/** A new thread through the API, so `/ai` (which resumes the latest) opens it. */
async function seedThread(page: Page): Promise<void> {
  const res = await page.request.post('/api/chat/threads', {
    headers: { 'Content-Type': 'application/json' },
    data: {},
  });
  if (!res.ok()) throw new Error(`thread create failed: ${res.status()}`);
  const { data: thread } = (await res.json()) as { data: { id: string } };
  created.threadIds.push(thread.id);
}

/** Send a chat message via the composer and wait for the assistant reply to render. */
async function sendChatMessage(page: Page, text: string, duringThreadLoad = false): Promise<void> {
  // Most journeys start after the initial load. The dedicated read-answer
  // regression deliberately sends while an older thread response is held.
  if (!duringThreadLoad) await page.waitForLoadState('networkidle');
  // /ai may post into a thread it created itself rather than the seeded one, so
  // the turn's own thread id is what afterAll deletes.
  const turn = page.waitForRequest(
    (req) => req.method() === 'POST' && req.url().endsWith('/api/chat/turn'),
  );
  const composer = page.getByPlaceholder(/tell me what you have/i);
  await composer.fill(text);
  await page.getByRole('button', { name: /^send$/i }).click();
  const { threadId } = (await turn).postDataJSON() as { threadId: string };
  created.threadIds.push(threadId);
  // The optimistic user-bubble proves the composer fired; the assertions
  // after this wait for the assistant reply to land.
  await expect(page.locator('.msg.me').last()).toContainText(text);
}

/**
 * The QA org's one building. `ensureQaOrg` seeds the org through
 * `create_org_with_locations`, which names the building "Main building" and
 * files the `p_location_names` it is given ("QA Building") under it as ROOMS —
 * so the building's name is read here, never assumed. Tests 8 and 10 leave the
 * building out of their tool input and rely on the builds settling on the only
 * one; a second building would turn both into "which building?", hence the
 * count check.
 */
async function qaOnlyBuilding(): Promise<{ id: string; name: string }> {
  const { data, error } = await qaServiceClient()
    .from('locations')
    .select('id, name')
    .eq('organization_id', orgId);
  if (error) throw error;
  const buildings = (data ?? []) as { id: string; name: string }[];
  const only = buildings[0];
  if (buildings.length !== 1 || !only) {
    throw new Error(`QA org should hold exactly one building, found ${buildings.length}`);
  }
  return only;
}

/** The value cell of an action card's display row, found by the row's label. */
function displayRow(page: Page, card: Locator, label: string): Locator {
  return card
    .locator('.price-row', { has: page.locator('.price-vendor', { hasText: label }) })
    .locator('.p.mono');
}

// One worker per file protects the scripted provider and temporary QA role.
// Retry independent tests on their own; only the room and camera lifecycle
// pairs below share state and must be replayed together. Replaying the whole
// file after one cold-route failure exhausted the dev server's memory.
test.describe.configure({ mode: 'default' });

test.describe('Chat panel — golden paths', () => {
  // Exercise the cold settings route before the many chat write routes fill
  // the dev compiler's heap. A memory restart during router.push drops the
  // RSC request, which Chromium cannot recover by waiting longer.
  test('17) reports-overview + find-feature: the report reads against real data, and a settings ask opens the page', async ({
    page,
    context,
  }) => {
    // The run tag makes the saved reply findable by its text, whichever thread
    // /ai posted the turn to.
    const replyText = `Here is your usage so far (${RUN}). Alert rules live in Notification settings.`;
    await seedThread(page);
    // Real authenticated thread data, delayed only at delivery. The earlier
    // conversation must not overwrite a newer persisted read answer.
    let releaseInitialRead: () => void = () => undefined;
    const initialReadGate = new Promise<void>((resolve) => {
      releaseInitialRead = resolve;
    });
    let heldInitialRead = false;
    let releasedInitialRead = false;
    await context.route('**/api/chat/threads/*', async (route) => {
      if (route.request().method() !== 'GET' || heldInitialRead) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      heldInitialRead = true;
      await initialReadGate;
      await route.fulfill({ response });
      releasedInitialRead = true;
    });
    setFixture([
      {
        content: [{ type: 'tool_use', id: 'tu_rep_1', name: 'reports-overview', input: {} }],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_rep_2',
            name: 'find-feature',
            input: { query: 'notification rules' },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: replyText,
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await expect.poll(() => heldInitialRead).toBe(true);
    await sendChatMessage(
      page,
      'how are we using stock, and can you stop the low stock emails?',
      true,
    );
    await expect(
      page.locator('.msg.ai .bubble').getByText(/alert rules live in notification settings/i),
    ).toBeVisible({
      timeout: 20_000,
    });
    // Neither tool writes, so no card asks to confirm anything.
    await expect(page.getByRole('button', { name: /^confirm$/i })).toHaveCount(0);
    // The reply text streams in before the route saves the turn; the chips stay
    // disabled until the stream closes, which is after the save. Reading the
    // row any earlier races the insert.
    const openNotifications = page.getByRole('button', { name: 'Open Notification settings' });
    await expect(openNotifications).toBeEnabled({ timeout: 20_000 });

    // A tool that throws never reaches readSummary (lib/chat/loop.ts pushes a
    // read only on success), so both entries prove the hub loader ran against
    // the real schema and the guide matched the Settings page.
    const { data: reply, error } = await qaServiceClient()
      .from('chat_messages')
      .select('payload')
      .eq('organization_id', orgId)
      .eq('role', 'assistant')
      .eq('content', replyText)
      .single();
    if (error) throw error;
    const readTools = (
      (reply.payload as { readSummary?: { tool: string }[] } | null)?.readSummary ?? []
    ).map((r) => r.tool);
    expect(readTools).toEqual(['reports-overview', 'find-feature']);

    releaseInitialRead();
    await expect.poll(() => releasedInitialRead).toBe(true);
    await expect(page.locator('.msg.ai .bubble').getByText(replyText)).toBeVisible();

    // The chip is the new product path end to end: the server catalog, the
    // trusted-path check on both sides, and the route it opens.
    await openNotifications.click();
    // The local CI server compiles this settings route on its first visit.
    // Keep the real navigation assertion, but allow the same cold-route budget
    // as the test instead of failing while Next is still building the page.
    await expect(page).toHaveURL(/\/settings\/notifications$/, { timeout: 60_000 });
    await expect(page.getByRole('heading', { name: 'Notification preferences' })).toBeVisible();
  });

  test('1) low-stock read: assistant lists items, no proposal card rendered', async ({ page }) => {
    await seedThread(page);
    // The scripted assistant first calls the tool, then responds with text;
    // whatever the QA org's real low-stock list holds, the reply is canned.
    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_low_1',
            name: 'list-low-stock',
            input: {},
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: 'No items are below their reorder point right now.',
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, "what's low stock?");

    await expect(page.getByText(/no items are below their reorder point/i)).toBeVisible({
      timeout: 20_000,
    });

    // No write proposal → no Confirm button anywhere.
    await expect(page.getByRole('button', { name: /^confirm$/i })).toHaveCount(0);
  });

  test('2) snooze rec — confirm path renders ✓ Confirmed receipt', async ({ page }) => {
    const recId = await seedRec();
    await seedThread(page);

    const until = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    setFixture([
      // Iteration 1: model calls list-active-recs to ground the rec id.
      {
        content: [{ type: 'tool_use', id: 'tu_list_1', name: 'list-active-recs', input: {} }],
        stop_reason: 'tool_use',
      },
      // Iteration 2: model calls snooze-rec with the real recId.
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_snz_1',
            name: 'snooze-rec',
            input: { recId, until },
          },
        ],
        stop_reason: 'tool_use',
      },
      // Iteration 3 (explainer-only, no tools): plain-English confirm prompt.
      {
        content: [
          {
            type: 'text',
            text: "I'll snooze the Bandages recommendation for two weeks. Confirm?",
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, 'snooze the bandages rec for 2 weeks');

    // Proposal card renders with the rec's human label.
    await expect(page.getByRole('heading', { name: /snooze.*bandages/i })).toBeVisible({
      timeout: 20_000,
    });

    await page.getByRole('button', { name: /^confirm$/i }).click();
    await expect(page.getByText(/✓ confirmed/i)).toBeVisible({ timeout: 30_000 });
  });

  test('3) snooze rec — cancel path renders Cancelled receipt', async ({ page }) => {
    const recId = await seedRec();
    await seedThread(page);

    const until = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    setFixture([
      {
        content: [{ type: 'tool_use', id: 'tu_list_2', name: 'list-active-recs', input: {} }],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_snz_2',
            name: 'snooze-rec',
            input: { recId, until },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: 'Ready to snooze the Bandages rec — confirm or cancel.',
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, 'snooze bandages');

    await expect(page.getByRole('heading', { name: /snooze.*bandages/i })).toBeVisible({
      timeout: 20_000,
    });

    await page.getByRole('button', { name: /^cancel$/i }).click();
    // The receipt status pill renders "Cancelled" inside the proposal card.
    await expect(page.getByText(/^cancelled$/i)).toBeVisible({ timeout: 30_000 });
  });

  test('4) items-in-location read: assistant returns location contents, no proposal card rendered', async ({
    page,
  }) => {
    await seedThread(page);
    // No real location rows needed — the scripted assistant calls the tool,
    // gets back a result, then responds with the canned text. This exercises
    // the full registration→dispatch→wrapper→RPC seam.
    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_loc_1',
            name: 'items-in-location',
            input: { location: 'bedroom' },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: 'Bedroom holds your bed frames.',
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, "what's in the bedroom");

    await expect(
      page.locator('.msg.ai .bubble').getByText(/bedroom holds your bed frames/i),
    ).toBeVisible({
      timeout: 20_000,
    });

    // Read-only tool — no write proposal, no Confirm button.
    await expect(page.getByRole('button', { name: /^confirm$/i })).toHaveCount(0);
  });

  test('5) capability denial at confirm-time — 403 receipt with "permission denied"', async ({
    page,
  }) => {
    // To exercise the hard capability re-check at /confirm time, stage the
    // proposal first (owner: recommendation.act granted), then demote the QA
    // admin to staff (recommendation.act revoked for staff, migration
    // 20260728012910) between proposal and click. The session's role is read
    // from `users` per request, so the confirm route sees the demotion. Only
    // this org's own user row changes — never the global capability table.
    const recId = await seedRec();
    await seedThread(page);
    const sb = qaServiceClient();

    const until = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    setFixture([
      {
        content: [{ type: 'tool_use', id: 'tu_list_4', name: 'list-active-recs', input: {} }],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_snz_4',
            name: 'snooze-rec',
            input: { recId, until },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: 'Ready to snooze — confirm.' }],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, 'snooze bandages');

    // Proposal staged.
    await expect(page.getByRole('heading', { name: /snooze.*bandages/i })).toBeVisible({
      timeout: 20_000,
    });

    // Demote between proposal and confirm so the soft-gate (inside /turn)
    // doesn't fire — only the hard-gate (inside /confirm) does. Restore on
    // teardown so later tests don't break.
    const { error: demoteErr } = await sb
      .from('users')
      .update({ role: 'staff' })
      .eq('email', QA_ADMIN_EMAIL)
      .eq('organization_id', orgId);
    if (demoteErr) throw demoteErr;

    try {
      await page.getByRole('button', { name: /^confirm$/i }).click();
      // The confirm route inserts a `kind: receipt, status: failed` row whose
      // content is "Sorry — you don't have permission to do that." and the
      // proposal card surfaces "Failed — permission denied" inline.
      await expect(page.getByText(/permission denied/i).first()).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      await sb
        .from('users')
        .update({ role: 'owner' })
        .eq('email', QA_ADMIN_EMAIL)
        .eq('organization_id', orgId);
    }
  });

  test('6) invite-teammate: action card renders email + role, confirm sends the invite', async ({
    page,
  }) => {
    await seedThread(page);
    // The generic action envelope: the server stages `display` and the card
    // renders it without knowing the kind. Nothing to ground — the build only
    // checks the address is not already a member.
    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_inv_1',
            name: 'invite-teammate',
            input: { email: INVITE_EMAIL, role: 'staff' },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: `I'll invite ${INVITE_EMAIL} as staff. Confirm?` }],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, `invite ${INVITE_EMAIL} as staff`);

    await expect(page.getByRole('heading', { name: /invite qa-argus-/i })).toBeVisible({
      timeout: 20_000,
    });
    // The role row carries the role's plain-language description.
    const card = page.locator('.price-card', { hasText: /invite qa-argus-/i }).last();
    await expect(card.getByText('Role')).toBeVisible();
    await expect(card.getByText(/^staff — /)).toBeVisible();

    // The receipt row's content is the sentence the action's confirm returns,
    // and the conversation renders it under the resolved card — it is where
    // the admin learns the invite went out (or gets the accept link when the
    // email could not), so the DOM, not the confirm response, is what counts.
    await card.getByRole('button', { name: /^confirm$/i }).click();
    await expect(page.getByText(/✓ invited qa-argus-/i)).toBeVisible({ timeout: 30_000 });

    // The write really ran: the org now holds a pending invitation for the
    // address (deleted in afterAll).
    const { data: invitation } = await qaServiceClient()
      .from('invitations')
      .select('role, status')
      .eq('organization_id', orgId)
      .ilike('email', INVITE_EMAIL)
      .maybeSingle();
    expect(invitation).toMatchObject({ role: 'staff', status: 'pending' });
  });

  test('7) check-in-delivery: action card carries an editable quantity, cancel leaves stock untouched', async ({
    page,
  }) => {
    await seedThread(page);
    const sb = qaServiceClient();
    const before = await sb
      .from('inventory_items')
      .select('quantity_on_hand')
      .eq('id', itemId)
      .single();
    if (before.error) throw before.error;

    // No delivery awaits this item, so the build grounds it by fuzzy name
    // against inventory and stages the quantity as the card's editable number.
    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_chk_1',
            name: 'check-in-delivery',
            input: { item: ITEM_NAME, quantity: 4 },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: "I'll check in 4 Bandages into Receiving. Confirm?" }],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, `4 ${ITEM_NAME} just arrived`);

    await expect(page.getByRole('heading', { name: /check in .*bandages/i })).toBeVisible({
      timeout: 20_000,
    });
    const card = page.locator('.price-card', { hasText: /check in .*bandages/i }).last();
    // The envelope's editable number is a live field on the card (PM-168), not
    // a text row — an input's value is not text, so it is read as a value.
    await expect(card.getByRole('spinbutton', { name: /quantity received/i })).toHaveValue('4');
    // The build also stages a static "Quantity" row; the card drops it as the
    // number's twin, so an edited field can never sit beside a stale value.
    await expect(card.getByText(/^quantity$/i)).toHaveCount(0);
    await expect(card.getByText(/receiving room/i)).toBeVisible();

    await card.getByRole('button', { name: /^cancel$/i }).click();
    await expect(page.getByText(/^cancelled$/i)).toBeVisible({ timeout: 30_000 });

    // Cancel never reaches stockDelivery: the item holds exactly what it did.
    const after = await sb
      .from('inventory_items')
      .select('quantity_on_hand')
      .eq('id', itemId)
      .single();
    if (after.error) throw after.error;
    expect(after.data.quantity_on_hand).toBe(before.data.quantity_on_hand);
  });

  test.describe.serial('room creation and removal', () => {
    test('8) add-room: action card renders room + building, confirm creates the room', async ({
      page,
    }) => {
      await seedThread(page);
      const building = await qaOnlyBuilding();
      // No buildingId in the input: the build settles on the workspace's only
      // building itself (with two it would ask which). Nothing to ground — the
      // name is new, and the build only checks it is neither reserved nor taken.
      setFixture([
        {
          content: [
            {
              type: 'tool_use',
              id: 'tu_room_1',
              name: 'add-room',
              input: { name: ROOM_NAME },
            },
          ],
          stop_reason: 'tool_use',
        },
        {
          content: [{ type: 'text', text: `I'll add ${ROOM_NAME} to ${building.name}. Confirm?` }],
          stop_reason: 'end_turn',
        },
      ]);

      await page.goto('/ai');
      await sendChatMessage(page, `add a room called ${ROOM_NAME}`);

      await expect(page.getByRole('heading', { name: /add room qa argus room/i })).toBeVisible({
        timeout: 20_000,
      });
      const card = page.locator('.price-card', { hasText: /add room qa argus room/i }).last();
      await expect(displayRow(page, card, 'Building')).toHaveText(building.name);

      // The receipt sentence names the room and the building it landed in.
      await card.getByRole('button', { name: /^confirm$/i }).click();
      await expect(page.getByText(/✓ added room qa argus room/i)).toBeVisible({ timeout: 30_000 });

      // The write really ran: the org now holds the room, in that building
      // (removed by test 9, else in afterAll).
      const { data: room, error } = await qaServiceClient()
        .from('rooms')
        .select('id, location_id')
        .eq('organization_id', orgId)
        .ilike('name', ROOM_NAME)
        .maybeSingle();
      if (error || !room) throw error ?? new Error('add-room confirm left no rooms row');
      expect(room.location_id).toBe(building.id);
      createdRoomId = room.id as string;
    });

    test('9) remove-room: card states the room is empty, confirm removes it', async ({ page }) => {
      // Shares state with test 8 (serial mode): the id it read back is the one
      // list-rooms would have grounded here.
      test.skip(!createdRoomId, 'needs test 8');
      await seedThread(page);
      setFixture([
        {
          content: [
            {
              type: 'tool_use',
              id: 'tu_room_2',
              name: 'remove-room',
              input: { roomId: createdRoomId },
            },
          ],
          stop_reason: 'tool_use',
        },
        {
          content: [
            { type: 'text', text: `I'll remove ${ROOM_NAME} — it holds nothing. Confirm?` },
          ],
          stop_reason: 'end_turn',
        },
      ]);

      await page.goto('/ai');
      await sendChatMessage(page, `remove the room ${ROOM_NAME}`);

      await expect(page.getByRole('heading', { name: /remove room qa argus room/i })).toBeVisible({
        timeout: 20_000,
      });
      const card = page.locator('.price-card', { hasText: /remove room qa argus room/i }).last();
      // The build counts the room's live stock so the user knows what would move
      // to Unassigned before confirming; here there is none.
      await expect(displayRow(page, card, 'Items')).toHaveText('0');
      await expect(card.getByText(/the room is empty/i)).toBeVisible();

      await card.getByRole('button', { name: /^confirm$/i }).click();
      await expect(page.getByText(/✓ removed room qa argus room/i)).toBeVisible({
        timeout: 30_000,
      });

      // delete_room hard-deletes the row (the stock it moves to Unassigned is none here).
      const { data: room, error } = await qaServiceClient()
        .from('rooms')
        .select('id')
        .eq('id', createdRoomId)
        .maybeSingle();
      if (error) throw error;
      expect(room).toBeNull();
    });
  });

  test('10) create-request: action card lists the items and building, cancel creates nothing', async ({
    page,
  }) => {
    await seedThread(page);
    const building = await qaOnlyBuilding();
    const sb = qaServiceClient();
    // The asks the QA admin has made for the item. Narrowed to the admin
    // because guest-qr.spec asks for QA Gloves too, and a local run fans the
    // qa specs across workers (CI runs one).
    const { data: admin, error: adminErr } = await sb
      .from('users')
      .select('id')
      .eq('organization_id', orgId)
      .eq('email', QA_ADMIN_EMAIL)
      .single();
    if (adminErr) throw adminErr;
    const countAsks = async (): Promise<number> => {
      const { count, error } = await sb
        .from('stock_requests')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', orgId)
        .eq('requested_by', admin.id as string)
        .ilike('display_name', 'QA Gloves');
      if (error) throw error;
      return count ?? 0;
    };
    const before = await countAsks();

    // No building named: the QA admin has no home building and the org no
    // hub, so the build settles on the only building and stages the card. (A
    // hub, or a home building elsewhere, would make it refuse in the model's
    // turn instead — the two rules createRequests enforces, raised early.)
    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_req_1',
            name: 'create-request',
            input: { items: [{ name: 'QA Gloves', quantity: 2 }] },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: "I'll ask the hub for 2 QA Gloves. Confirm?" }],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, 'we need 2 QA Gloves');

    // Title: "Request N item(s) for <building>"; one row per item, then the
    // consequence.
    const title = `Request 1 item for ${building.name}`;
    await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 20_000 });
    const card = page.locator('.price-card', { hasText: title }).last();
    await expect(displayRow(page, card, 'QA Gloves')).toHaveText('2');
    await expect(card.getByText(/hub is notified/i)).toBeVisible();

    await card.getByRole('button', { name: /^cancel$/i }).click();
    await expect(page.getByText(/^cancelled$/i)).toBeVisible({ timeout: 30_000 });

    // Cancel never reaches createRequests: the admin has no new ask for the item.
    expect(await countAsks()).toBe(before);
  });

  test('11) restore-item: card names the room and the quantity, confirm puts the row back', async ({
    page,
  }) => {
    const sb = qaServiceClient();
    restoreItemId = await ensureQaItem(RESTORE_ITEM_NAME, RESTORE_QUANTITY, 4);
    const { data: admin, error: adminErr } = await sb
      .from('users')
      .select('id')
      .eq('organization_id', orgId)
      .eq('email', QA_ADMIN_EMAIL)
      .single();
    if (adminErr) throw adminErr;
    // Soft-removed the way the row itself records it — the three columns
    // `soft_remove_inventory_item` writes (0026) — rather than through that RPC,
    // which reads `auth.uid()` and so has no meaning from a service client. This
    // is the same seeding style as seedRec above.
    const removed = await sb
      .from('inventory_items')
      .update({
        removed_at: new Date().toISOString(),
        removed_by: admin.id as string,
        removed_reason: RESTORE_REASON,
      })
      .eq('id', restoreItemId);
    if (removed.error) throw removed.error;

    await seedThread(page);
    setFixture([
      // list-removed-items is the ONLY read that can see a removed row — every
      // other inventory read filters them out — so it is what grounds the id.
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_rmv_1',
            name: 'list-removed-items',
            input: { item: RESTORE_ITEM_NAME },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_rst_1',
            name: 'restore-item',
            input: { itemIds: [restoreItemId] },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [{ type: 'text', text: `I'll put ${RESTORE_ITEM_NAME} back. Confirm?` }],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, `put ${RESTORE_ITEM_NAME} back`);

    await expect(page.getByRole('heading', { name: /restore qa argus gauze/i })).toBeVisible({
      timeout: 20_000,
    });
    const card = page.locator('.price-card', { hasText: /restore qa argus gauze/i }).last();
    // Every row is read off the removed row itself: one id means one room, and
    // the quantity is what it comes back with — removing never zeroed the count.
    await expect(displayRow(page, card, 'Item')).toHaveText(RESTORE_ITEM_NAME);
    await expect(displayRow(page, card, 'Room')).toHaveText('QA Pantry');
    await expect(displayRow(page, card, 'Quantity')).toHaveText(String(RESTORE_QUANTITY));
    await expect(displayRow(page, card, 'Reason')).toHaveText(RESTORE_REASON);
    // What restoring does NOT bring back — the removal's cascade is one-way.
    await expect(
      card.getByText(/reorder suggestions the removal cancelled stay cancelled/i),
    ).toBeVisible();

    await card.getByRole('button', { name: /^confirm$/i }).click();
    // The receipt names the rooms the row came back in and the count it holds,
    // both read back after the write rather than carried on the card.
    await expect(
      page.getByText(
        new RegExp(
          `✓ Restored ${RESTORE_ITEM_NAME} in QA Pantry — ${RESTORE_QUANTITY} on hand`,
          'i',
        ),
      ),
    ).toBeVisible({ timeout: 30_000 });

    // The write really ran: the row is live again, at the quantity it had.
    const { data: back, error } = await sb
      .from('inventory_items')
      .select('removed_at, removed_by, removed_reason, quantity_on_hand')
      .eq('id', restoreItemId)
      .single();
    if (error) throw error;
    expect(back.removed_at).toBeNull();
    expect(back.removed_by).toBeNull();
    expect(back.removed_reason).toBeNull();
    expect(back.quantity_on_hand).toBe(RESTORE_QUANTITY);
  });

  test('12) seed-recommended-targets: card previews a real count, cancel sets no target', async ({
    page,
  }) => {
    const sb = qaServiceClient();
    // The card's number is the seeder's own dry run, so it only exists when the
    // org has BOTH a usage volume and a stocked row with no target. The QA
    // baseline has neither — `ensureQaOrg` never writes `daily_volume` (no
    // column default; only onboarding's volume step and /api/par/volume set it,
    // and neither runs against this org), and every baseline item carries an
    // operator target — so without this setup the build would refuse instead of
    // staging a card. Both loans are handed back in afterAll.
    priorDailyVolume = await setQaOrgDailyVolume(QA_DAILY_VOLUME);
    dailyVolumeBorrowed = true;
    untrackedItemId = await ensureQaItem(UNTRACKED_ITEM_NAME, UNTRACKED_QUANTITY, 0);

    /** Rows the seeder has ever sized in this org — the write's own fingerprint. */
    const countRecommended = async (): Promise<number> => {
      const { count, error } = await sb
        .from('inventory_items')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', orgId)
        .eq('reorder_point_source', 'recommended');
      if (error) throw error;
      return count ?? 0;
    };
    const before = await countRecommended();

    await seedThread(page);
    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_seed_1',
            name: 'seed-recommended-targets',
            input: {},
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: "I'll set a recommended target on every item that has none. Confirm?",
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, 'set targets on everything that has none');

    await expect(
      page.getByRole('heading', { name: /set recommended targets on \d+ items?/i }),
    ).toBeVisible({ timeout: 20_000 });
    const card = page.locator('.price-card', { hasText: /set recommended targets on/i }).last();
    // A real number from the dry run, not one the script chose: the target-less
    // row seeded above guarantees at least one.
    await expect(displayRow(page, card, 'Items being sized')).toHaveText(/^[1-9]\d*$/);
    // PM-432: a target-less row is unmeasured at ANY quantity, so handing it one
    // is what can make it read as low — the card says so before anything lands.
    await expect(card.getByText(/untracked start being measured/i)).toBeVisible();
    await expect(card.getByText(/a target a person set is never touched/i)).toBeVisible();

    await card.getByRole('button', { name: /^cancel$/i }).click();
    await expect(page.getByText(/^cancelled$/i)).toBeVisible({ timeout: 30_000 });

    // Cancel never reaches seedRecommendedPars: no row anywhere in the org was
    // sized, and the target-less row this test staged is still target-less.
    expect(await countRecommended()).toBe(before);
    const { data: untouched, error } = await sb
      .from('inventory_items')
      .select('reorder_point, reorder_point_source')
      .eq('id', untrackedItemId)
      .single();
    if (error) throw error;
    expect(untouched.reorder_point).toBe(0);
    expect(untouched.reorder_point_source).toBeNull();
  });

  test.describe.serial('camera pause and review', () => {
    test('13) pause-camera: refuses a browser camera, even one still read as watching', async ({
      page,
    }) => {
      const sb = qaServiceClient();
      // A camera of this run's own, watching a room of its own. `createQaCamera`
      // seeds a webcam the hub still reads as watching (active, in a real room,
      // seen just now). Browser capture was retired, so pause-camera refuses it
      // anyway: once paused it would read as Retired, with nothing to resume it.
      const camera = await createQaCamera(CAMERA_ROOM_NAME);
      cameraId = camera.id;
      cameraRoomId = camera.roomId;
      created.cameraIds.push(camera.id);

      await seedThread(page);
      setFixture([
        // list-cameras is the only read that hands back a camera id, and it IS
        // `loadCameraHub` — the same view the Cameras page renders.
        {
          content: [{ type: 'tool_use', id: 'tu_cam_1', name: 'list-cameras', input: {} }],
          stop_reason: 'tool_use',
        },
        {
          content: [
            {
              type: 'tool_use',
              id: 'tu_pause_1',
              name: 'pause-camera',
              input: { cameraId: camera.id },
            },
          ],
          stop_reason: 'tool_use',
        },
        {
          content: [
            {
              type: 'text',
              text: `${CAMERA_ROOM_NAME} cannot be paused. Remove it from Cameras instead.`,
            },
          ],
          stop_reason: 'end_turn',
        },
      ]);

      await page.goto('/ai');
      await sendChatMessage(page, `pause the camera in ${CAMERA_ROOM_NAME}`);

      const refusal = page
        .locator('.msg.ai .bubble')
        .getByText(new RegExp(`${CAMERA_ROOM_NAME} cannot be paused`, 'i'));
      await expect(refusal).toBeVisible({ timeout: 20_000 });
      // The refusal stages nothing: no pause card, nothing to confirm.
      await expect(
        page.getByRole('heading', { name: `Pause monitoring on ${CAMERA_ROOM_NAME}` }),
      ).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^confirm$/i })).toHaveCount(0);

      // Nothing was written: the row is still active (and is deleted in afterAll).
      const { data: after, error } = await sb
        .from('cameras')
        .select('status')
        .eq('id', camera.id)
        .single();
      if (error) throw error;
      expect(after.status).toBe('active');
    });

    test('14) dismiss-all-camera-reviews: card states the waiting count, cancel discards nothing', async ({
      page,
    }) => {
      // Shares test 13's camera (serial mode): `inference_results.camera_id` is
      // NOT NULL, so a queued question cannot exist without a real camera row.
      test.skip(!cameraId, 'needs test 13');
      const sb = qaServiceClient();
      // One question, in the PM-449 text contract's `unidentified_grab` shape —
      // exactly what `/api/agent/results` builds, `routeAgentResult` stamps with
      // `review_reason` plus the zero sentinel, and the confidence gate parks as
      // `needs_review`. Text-contract rows are the ones the queue surfaces
      // WITHOUT a photo, which is why this one needs no stored image to count.
      // Written with the service client: `inference_results` has no tenant INSERT
      // policy at all — every writer is a SECURITY DEFINER RPC.
      const { data: question, error: questionErr } = await sb
        .from('inference_results')
        .insert({
          organization_id: orgId,
          camera_id: cameraId,
          source_room_id: cameraRoomId,
          captured_at: new Date().toISOString(),
          status: 'needs_review',
          summary: {
            qa_camera_fixture: cameraId,
            event_type: 'unresolved_activity',
            contract: 'text-v1',
            subject: 'Unidentified grab',
            review: { item_name: null, quantity: 1, direction: null },
            display_text: CAMERA_QUESTION_NOTE,
            review_reason: 'action_unknown',
            needs_backend_correlation: true,
          },
          pending_deltas: [
            {
              inventory_item_id: null,
              class_name: 'Unidentified grab',
              quantity: 0,
              confidence: 0,
              user_confirmed: false,
              machine_corroborated: false,
              event_evidence_verified: false,
              quantity_basis: 'unknown',
              inventory_delta_direction: 'none',
            },
          ],
        })
        .select('id')
        .single();
      if (questionErr || !question) {
        throw questionErr ?? new Error('inference_results insert returned no row');
      }
      const questionId = question.id as string;

      /**
       * Camera questions still waiting anywhere in this org — the sweep's own
       * fingerprint, and deliberately broader than the card's number (which also
       * applies the queue's content and retention filters), because what must not
       * move is EVERY row's status, not just the ones a screen would render.
       */
      const countWaiting = async (): Promise<number> => {
        const { count, error } = await sb
          .from('inference_results')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', orgId)
          .eq('status', 'needs_review');
        if (error) throw error;
        return count ?? 0;
      };
      const before = await countWaiting();

      await seedThread(page);
      setFixture([
        {
          content: [{ type: 'tool_use', id: 'tu_rev_1', name: 'list-camera-reviews', input: {} }],
          stop_reason: 'tool_use',
        },
        // No cameraId: the org-wide sweep, the widest blast radius in the cluster
        // — it reaches past the queue's own page, cap and retention filters.
        {
          content: [
            { type: 'tool_use', id: 'tu_rev_2', name: 'dismiss-all-camera-reviews', input: {} },
          ],
          stop_reason: 'tool_use',
        },
        {
          content: [
            {
              type: 'text',
              text: 'I can clear the whole camera review queue. Confirm or cancel.',
            },
          ],
          stop_reason: 'end_turn',
        },
      ]);

      await page.goto('/ai');
      await sendChatMessage(page, 'clear the camera review queue');

      // Title and row both quote the queue's OWN total (a "+" suffix once the
      // backlog passes the read cap, which is why neither is a fixed number) —
      // the question seeded above guarantees it is at least one.
      await expect(
        page.getByRole('heading', { name: /^discard all \d+\+? camera questions?$/i }),
      ).toBeVisible({ timeout: 20_000 });
      const card = page.locator('.price-card', { hasText: /discard all \d+\+? camera/i }).last();
      await expect(displayRow(page, card, 'Waiting')).toHaveText(/^[1-9]\d*\+? questions?$/);
      // The review screen's own confirmation, word for word: the sweep is broader
      // than the queue it is launched from, and it decides nothing about stock.
      await expect(
        card.getByText(/everything still waiting for review is discarded/i),
      ).toBeVisible();
      await expect(
        card.getByText(/including older entries the queue no longer shows/i),
      ).toBeVisible();
      await expect(card.getByText(/no inventory counts will change/i)).toBeVisible();
      await expect(card.getByText(/this cannot be undone/i)).toBeVisible();

      await card.getByRole('button', { name: /^cancel$/i }).click();
      await expect(page.getByText(/^cancelled$/i)).toBeVisible({ timeout: 30_000 });

      // Cancel never reaches rejectAllInferenceResults: not one row in the org
      // left `needs_review`, and the question this test queued is untouched —
      // still waiting, still unanswered by anyone.
      expect(await countWaiting()).toBe(before);
      const { data: still, error } = await sb
        .from('inference_results')
        .select('status, reviewed_at, reviewed_by')
        .eq('id', questionId)
        .single();
      if (error) throw error;
      expect(still.status).toBe('needs_review');
      expect(still.reviewed_at).toBeNull();
      expect(still.reviewed_by).toBeNull();
    });
  });

  test('15) accept-reorder-threshold: card shows the current target and why, confirm sets the suggested one', async ({
    page,
  }) => {
    const sb = qaServiceClient();
    // A row of this test's own at a known operator target, and one pending
    // suggestion on it, raised through the sweeps' own RPC (see
    // createQaReorderProposal — the table takes no tenant writes at all).
    acceptTargetItemId = await ensureQaItem(ACCEPT_TARGET_ITEM_NAME, 10, TARGET_BEFORE);
    const proposalId = await createQaReorderProposal(
      acceptTargetItemId,
      TARGET_SUGGESTED,
      TARGET_BASIS,
    );
    created.proposalIds.push(proposalId);

    await seedThread(page);
    setFixture([
      // list-reorder-proposals is the only read that hands back a suggestion id,
      // under the Inventory suggestions tab's own filter: pending, this org, and
      // on a stock row that has not been removed.
      {
        content: [{ type: 'tool_use', id: 'tu_thr_1', name: 'list-reorder-proposals', input: {} }],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_thr_2',
            name: 'accept-reorder-threshold',
            input: { proposalId },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: `I'll set the target for ${ACCEPT_TARGET_ITEM_NAME} to ${TARGET_SUGGESTED}. Confirm?`,
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, `accept the target suggestion for ${ACCEPT_TARGET_ITEM_NAME}`);

    const title = `Set the target level for ${ACCEPT_TARGET_ITEM_NAME}`;
    await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 20_000 });
    const card = page.locator('.price-card', { hasText: title }).last();
    // A target is per room, so the card names the row it lands on.
    await expect(displayRow(page, card, 'Item')).toHaveText(ACCEPT_TARGET_ITEM_NAME);
    await expect(displayRow(page, card, 'Room')).toHaveText('QA Pantry');
    await expect(displayRow(page, card, 'Current target')).toHaveText(String(TARGET_BEFORE));
    // Nobody should accept a number with no provenance: the basis, in words.
    await expect(displayRow(page, card, 'Why')).toHaveText(TARGET_REASON);
    // The suggested number is the card's editable field — never also a row, so
    // an edited field cannot sit beside a stale value.
    await expect(card.getByRole('spinbutton', { name: /new target level/i })).toHaveValue(
      String(TARGET_SUGGESTED),
    );
    await expect(card.getByText(/^suggested$/i)).toHaveCount(0);
    // PM-432: the target decides when the row counts as low AND is the par the
    // reorder engine sizes Buy board and Move tab work from — the card names
    // both effects, and that nothing is bought.
    await expect(card.getByText(/changes when this item counts as low/i)).toBeVisible();
    await expect(card.getByText(/show up on the buy board or the move tab/i)).toBeVisible();
    await expect(card.getByText(/nothing is ordered and no count changes/i)).toBeVisible();

    await card.getByRole('button', { name: /^confirm$/i }).click();
    // The receipt's number is the target read back AFTER the RPC, not the card's.
    await expect(
      page.getByText(
        new RegExp(
          `✓ Set the target for ${ACCEPT_TARGET_ITEM_NAME} in QA Pantry to ${TARGET_SUGGESTED} — it counts as low below that`,
          'i',
        ),
      ),
    ).toBeVisible({ timeout: 30_000 });

    // The write really ran: the row carries the suggested target (put back in
    // afterAll), and confirm_reorder_threshold decided the suggestion with it.
    const { data: item, error: itemErr } = await sb
      .from('inventory_items')
      .select('reorder_point')
      .eq('id', acceptTargetItemId)
      .single();
    if (itemErr) throw itemErr;
    expect(item.reorder_point).toBe(TARGET_SUGGESTED);
    const { data: decided, error } = await sb
      .from('reorder_threshold_proposals')
      .select('status, final_value, decided_at')
      .eq('id', proposalId)
      .single();
    if (error) throw error;
    expect(decided.status).toBe('accepted');
    expect(decided.final_value).toBe(TARGET_SUGGESTED);
    expect(decided.decided_at).not.toBeNull();
  });

  test('16) reject-reorder-threshold: card shows the number being turned down, cancel decides nothing', async ({
    page,
  }) => {
    const sb = qaServiceClient();
    // Its own row and suggestion, independent of test 15's accept.
    const rejectItemId = await ensureQaItem(REJECT_TARGET_ITEM_NAME, 10, TARGET_BEFORE);
    const proposalId = await createQaReorderProposal(rejectItemId, TARGET_SUGGESTED, TARGET_BASIS);
    created.proposalIds.push(proposalId);

    await seedThread(page);
    setFixture([
      {
        content: [{ type: 'tool_use', id: 'tu_thr_3', name: 'list-reorder-proposals', input: {} }],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_thr_4',
            name: 'reject-reorder-threshold',
            input: { proposalId },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: `I can turn down the suggested target for ${REJECT_TARGET_ITEM_NAME}. Confirm or cancel.`,
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, `turn down the target suggestion for ${REJECT_TARGET_ITEM_NAME}`);

    const title = `Dismiss the target suggestion for ${REJECT_TARGET_ITEM_NAME}`;
    await expect(page.getByRole('heading', { name: title })).toBeVisible({ timeout: 20_000 });
    const card = page.locator('.price-card', { hasText: title }).last();
    await expect(displayRow(page, card, 'Item')).toHaveText(REJECT_TARGET_ITEM_NAME);
    await expect(displayRow(page, card, 'Room')).toHaveText('QA Pantry');
    await expect(displayRow(page, card, 'Current target')).toHaveText(String(TARGET_BEFORE));
    // No editable number on this card, so the value being turned down is a row:
    // declining a number without seeing it is not a decision.
    await expect(displayRow(page, card, 'Suggested')).toHaveText(String(TARGET_SUGGESTED));
    await expect(card.getByRole('spinbutton')).toHaveCount(0);
    await expect(displayRow(page, card, 'Why')).toHaveText(TARGET_REASON);
    await expect(card.getByText(/the target stays exactly as it is/i)).toBeVisible();
    await expect(card.getByText(/nothing is ordered and no count changes/i)).toBeVisible();

    await card.getByRole('button', { name: /^cancel$/i }).click();
    await expect(page.getByText(/^cancelled$/i)).toBeVisible({ timeout: 30_000 });

    // Cancel never reaches reject_reorder_threshold: the suggestion is still
    // pending and undecided, and the row's target is exactly what it was.
    const { data: still, error: stillErr } = await sb
      .from('reorder_threshold_proposals')
      .select('status, final_value, decided_at, decided_by')
      .eq('id', proposalId)
      .single();
    if (stillErr) throw stillErr;
    expect(still.status).toBe('pending');
    expect(still.final_value).toBeNull();
    expect(still.decided_at).toBeNull();
    expect(still.decided_by).toBeNull();
    const { data: item, error } = await sb
      .from('inventory_items')
      .select('reorder_point')
      .eq('id', rejectItemId)
      .single();
    if (error) throw error;
    expect(item.reorder_point).toBe(TARGET_BEFORE);
  });
});

test.describe('Mate Day-1/Day-2 — UI rendering', () => {
  test('reorder-plan: assistant Markdown table renders as a real <table>', async ({ page }) => {
    await seedThread(page);
    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_rp_1',
            name: 'reorder-plan',
            input: { window: 'this_week' },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text:
              "Here's what to order this week:\n\n" +
              '| Item | Urgency | Days to stockout | Vendor | Landed cost |\n' +
              '|---|---|---|---|---|\n' +
              '| Bandages | high | 4 | BetterCo | $3.25 |\n',
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, 'what should we order this week?');

    // The bubble contains an actual <table>, not raw pipe characters in a <p>.
    const table = page.locator('.msg.ai .bubble table').last();
    await expect(table).toBeVisible({ timeout: 20_000 });
    await expect(table.locator('thead th')).toHaveCount(5);
    await expect(table.locator('tbody td').first()).toHaveText('Bandages');
  });

  test('review-invoice: matched + unrecognized sections render in chat', async ({ page }) => {
    await seedThread(page);
    // Faking the tool's *output* shape doesn't matter for UI rendering — the
    // chat panel only renders the assistant's text reply. We just need the
    // scripted assistant to produce the structured text we'd expect after
    // review-invoice returns.
    const fakeInvoiceId = '00000000-0000-4000-8000-000000000aaa';
    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_rv_1',
            name: 'review-invoice',
            input: { invoiceId: fakeInvoiceId },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text:
              '### Matched (1)\n\n' +
              '- **Bandages** — qty 6, $4.50/unit\n\n' +
              '### Unrecognized (2)\n\n' +
              '- Toothbrush bulk pack — ambiguous (2 candidates)\n' +
              '- Mystery Widget XYZ-12 — no match\n',
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, `review invoice ${fakeInvoiceId}`);

    const bubble = page.locator('.msg.ai .bubble').last();
    await expect(bubble.getByRole('heading', { name: /matched.*1/i })).toBeVisible({
      timeout: 20_000,
    });
    await expect(bubble.getByRole('heading', { name: /unrecognized.*2/i })).toBeVisible();
    await expect(bubble.getByText(/Mystery Widget XYZ-12/)).toBeVisible();
  });

  test('confirm-invoice: ActionProposalCard renders vendor + per-line displayNames', async ({
    page,
  }) => {
    await seedThread(page);
    // The confirm builder verifies the invoice + items belong to the org —
    // so this needs real ids, not fakes.
    const { data: invoice, error: invErr } = await qaServiceClient()
      .from('invoices')
      .insert({
        organization_id: orgId,
        vendor_name: 'Acme Medical Supply',
        invoice_date: new Date().toISOString().slice(0, 10),
        total_amount: 27.0,
        ocr_status: 'complete',
        review_status: 'pending',
        parsed_lines: [{ description: 'Bandages 4x4', quantity: 6, unit_price: 4.5, amount: 27 }],
      })
      .select('id')
      .single();
    if (invErr || !invoice) throw invErr ?? new Error('invoice insert returned no row');
    created.invoiceIds.push(invoice.id as string);

    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_ci_1',
            name: 'confirm-invoice',
            input: {
              invoiceId: invoice.id,
              lines: [{ inventoryItemId: itemId, quantity: 6 }],
            },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: "I'll confirm 1 line from Acme Medical Supply — Bandages +6.",
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, `confirm invoice ${invoice.id}`);

    // ActionProposalCard variant: title "Confirm N lines from VendorName".
    await expect(
      page.getByRole('heading', { name: /confirm 1 line from acme medical supply/i }),
    ).toBeVisible({ timeout: 20_000 });
    // Per-line display name shown.
    const card = page.locator('.price-card', { hasText: /confirm 1 line from acme/i }).last();
    await expect(card.getByText('Bandages')).toBeVisible();
    await expect(card.getByText(/\+6/)).toBeVisible();
    // Both buttons offered until user confirms.
    await expect(card.getByRole('button', { name: /^confirm$/i })).toBeVisible();
    await expect(card.getByRole('button', { name: /^cancel$/i })).toBeVisible();
  });

  test('add-inventory with identifier: proposal card carries NDC-prefixed name', async ({
    page,
  }) => {
    await seedThread(page);

    setFixture([
      {
        content: [
          {
            type: 'tool_use',
            id: 'tu_ai_1',
            name: 'add-inventory',
            input: {
              items: [
                {
                  name: 'NDC 12345-678-90',
                  quantity: 5,
                  identifier: { kind: 'ndc', value: '12345-678-90' },
                },
              ],
            },
          },
        ],
        stop_reason: 'tool_use',
      },
      {
        content: [
          {
            type: 'text',
            text: "I'll add 5 units of the item with NDC 12345-678-90. Confirm?",
          },
        ],
        stop_reason: 'end_turn',
      },
    ]);

    await page.goto('/ai');
    await sendChatMessage(page, 'add 5 of NDC 12345-678-90');

    await expect(page.getByRole('heading', { name: /add 1 item/i })).toBeVisible({
      timeout: 20_000,
    });
    // The identifier-carrying name is rendered inside the card body, and the
    // quantity sits in the live card's editable number field (PM-168 editable
    // proposals) — an input's value is not text, so it is read as a value.
    const card = page.locator('.price-card', { hasText: /add 1 item/i }).last();
    await expect(card.getByText(/NDC 12345-678-90/)).toBeVisible();
    await expect(
      card.getByRole('spinbutton', { name: /quantity of NDC 12345-678-90/i }),
    ).toHaveValue('5');
  });
});
