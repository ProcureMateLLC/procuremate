import { CAMERA_CLIP_CONSENT_VERSION } from '../../../lib/camera/camera-privacy-copy';
import { legalConsentMetadata, LEGAL_CONSENT_VERSION } from '@procuremate/shared-types';
/**
 * Stable seeded QA org (PM-353). Unlike `seedTestOrg` (throwaway `e2e-<ts>`
 * orgs per test), this maintains ONE durable org with fixed users so the
 * storageState global setup, the AI-generated critical-flow suite, and the
 * nightly exploratory agent all walk the same known world.
 *
 * Idempotent by construction: the org is created through the same
 * `create_org_with_locations` RPC onboarding uses (which returns the existing
 * org when the user already has one), users are found-or-created by fixed
 * email, and inventory rows are found-or-created by display name.
 *
 * Per Supabase testing guidance we never reset the database — anything a test
 * creates beyond this baseline must use unique names and clean up after
 * itself (see tests/e2e/README.md).
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import WebSocket from 'ws';
import { TOUR_COMPLETED_KEY } from '@/lib/tour/completion';
import { MONITORING_NOTICE_VERSION } from '@/lib/signage/notice';
import { SIGNAGE_ACK_KEY, SIGNAGE_ACK_VERSION_KEY } from '@/lib/signage/read';
import {
  deleteOwnedQaCameras,
  qaCameraFixture,
  recoverQaCameraFixtures,
} from './qa-camera-cleanup';
import { deleteQaCatalogRows } from './qa-catalog-cleanup';

const SUPA_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? 'http://localhost:54321';
const SUPA_ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const SUPA_SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

const QA_ORG_NAME = 'QA Automation Org';
export const QA_ADMIN_EMAIL = process.env.QA_ADMIN_EMAIL ?? 'qa-admin@procuremate-e2e.test';
export const QA_STAFF_EMAIL = process.env.QA_STAFF_EMAIL ?? 'qa-staff@procuremate-e2e.test';
// Test-only accounts on a test project; override via env where that matters.
export const QA_PASSWORD = process.env.QA_USER_PASSWORD ?? 'qa-e2e-Password-1234';
/** How far ahead every run pushes the QA org's trial end (see `ensureQaOrg`). */
const QA_TRIAL_DAYS_AHEAD = 30;
/** Fixed stamp so both QA accounts always read as "tour finished" (see `ensureQaOrg`). */
const QA_TOUR_COMPLETED_AT = '2026-01-01T00:00:00.000Z';

export function qaConfigured(): boolean {
  return Boolean(SUPA_SERVICE && SUPA_ANON);
}

/** Service-role client for spec-level seeding/cleanup (RLS-bypassing — QA data only). */
export function qaServiceClient(): SupabaseClient {
  return service();
}

/** The stable QA org's id (by its fixed name). Throws if the org isn't seeded yet. */
export async function qaOrgId(sb: SupabaseClient = service()): Promise<string> {
  const { data, error } = await sb
    .from('organizations')
    .select('id')
    .eq('name', QA_ORG_NAME)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data?.id) throw new Error(`QA org "${QA_ORG_NAME}" not found — run global setup first`);
  return data.id as string;
}

/**
 * Hard-delete items a spec created (matched case-insensitively by display
 * name — `resolveOrCreateCanonical` Title-Cases names on save, so an exact
 * match would miss the very rows the spec made). Removes dependent
 * inventory_changes first so the delete never trips FK restrictions, then the
 * shared catalog rows the items were made on (`deleteQaCatalogRows`).
 */
export async function deleteQaItemsByName(names: string[]): Promise<void> {
  const sb = service();
  const orgId = await qaOrgId(sb);
  const items: { id: string; canonical_item_id: string | null }[] = [];
  for (const name of names) {
    const { data } = await sb
      .from('inventory_items')
      .select('id, canonical_item_id')
      .eq('organization_id', orgId)
      .ilike('display_name', name);
    items.push(...((data ?? []) as { id: string; canonical_item_id: string | null }[]));
  }
  if (items.length === 0) return;
  const ids = items.map((item) => item.id);
  await sb.from('inventory_changes').delete().in('inventory_item_id', ids);
  await sb.from('inventory_items').delete().in('id', ids);
  await deleteQaCatalogRows(
    sb,
    items.flatMap((item) => (item.canonical_item_id ? [item.canonical_item_id] : [])),
    names,
  );
}

/**
 * Hard-delete rooms a spec created (matched case-insensitively by name —
 * `create_room` stores the title-cased name the add-room tool hands it, so an
 * exact match would miss the very rows the spec made). A room a spec leaves
 * behind should be empty; whatever stock is still in it goes first (changes,
 * then items) so the delete never trips FK restrictions.
 */
export async function deleteQaRoomsByName(names: string[]): Promise<void> {
  const sb = service();
  const orgId = await qaOrgId(sb);
  const roomIds: string[] = [];
  for (const name of names) {
    const { data } = await sb
      .from('rooms')
      .select('id')
      .eq('organization_id', orgId)
      .ilike('name', name);
    for (const r of (data ?? []) as { id: string }[]) roomIds.push(r.id);
  }
  if (roomIds.length === 0) return;
  const { data: items } = await sb
    .from('inventory_items')
    .select('id')
    .eq('organization_id', orgId)
    .in('room_id', roomIds);
  const itemIds = ((items ?? []) as { id: string }[]).map((r) => r.id);
  if (itemIds.length > 0) {
    await sb.from('inventory_changes').delete().in('inventory_item_id', itemIds);
    await sb.from('inventory_items').delete().in('id', itemIds);
  }
  await sb.from('rooms').delete().in('id', roomIds);
}

/**
 * Hard-delete the QA org's invitations to the given addresses — what a spec's
 * confirmed `invite-teammate` leaves behind. Matched case-insensitively because
 * `create_invitation` lowercases the address on insert; every status goes, since
 * a re-run must not find last run's pending row already there.
 */
export async function deleteQaInvitationsByEmail(emails: string[]): Promise<void> {
  const sb = service();
  const orgId = await qaOrgId(sb);
  for (const email of emails) {
    await sb.from('invitations').delete().eq('organization_id', orgId).ilike('email', email);
  }
}

/** One seeded camera and the room it watches — a camera's NAME is its room's. */
export interface QaCamera {
  id: string;
  roomId: string;
  roomName: string;
}

/**
 * Seed one camera watching a QA room (found-or-created by name), in the shape
 * the Cameras page reads as watching: `active`, assigned to a real room, and
 * last seen just now. `webcam` rather than `rtsp`, because an rtsp camera with
 * no paired helper reads as needing setup, and a camera that needs setup is not
 * watching anything. Browser capture was retired, so once this fixture is older
 * than `CAMERA_STALE_WINDOW_MS`, or paused, `buildCameraHub` reads it as
 * "Retired" (not "Not responding"), and pause-camera and resume-camera refuse it
 * either way.
 *
 * Written with the service client on purpose: `guard_camera_activation`
 * (migration 20260731171849) refuses an `active` INSERT from an authenticated
 * caller that does not carry that caller's OWN frame-egress acknowledgement,
 * and skips a service-role writer entirely. The acknowledgement columns are
 * filled in anyway so the row matches what camera setup leaves behind.
 *
 * Hand the id to `deleteQaCameras` afterwards, and the room name to
 * `deleteQaRoomsByName` AFTER that — `cameras.room_id` pins its room.
 */
export async function createQaCamera(roomName: string): Promise<QaCamera> {
  const sb = service();
  const orgId = await qaOrgId(sb);
  await recoverQaCameraFixtures(sb, orgId);
  const roomId = await ensureRoom(sb, orgId, roomName);
  const { data: admin, error: adminError } = await sb
    .from('users')
    .select('id')
    .eq('organization_id', orgId)
    .eq('email', QA_ADMIN_EMAIL)
    .single();
  if (adminError) throw new Error(`QA admin lookup failed: ${adminError.message}`);
  const now = new Date().toISOString();
  const { data, error } = await sb
    .from('cameras')
    .insert({
      organization_id: orgId,
      room_id: roomId,
      connection_type: 'webcam',
      status: 'active',
      device_info: { qa_camera_fixture: qaCameraFixture(roomName) },
      last_seen_at: now,
      frame_egress_acknowledged_at: now,
      frame_egress_acknowledged_by: admin.id as string,
      frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
    })
    .select('id')
    .single();
  if (error) throw new Error(`camera insert failed: ${error.message}`);
  return { id: data.id as string, roomId, roomName };
}

/**
 * Remove only this execution's tagged synthetic cameras and fake questions.
 * Refuse real events, stock history, changed ownership and untagged questions.
 * Questions go first because the database protects camera inference history.
 * Both this teardown and cancelled-run recovery check every delete result.
 */
export async function deleteQaCameras(cameraIds: string[]): Promise<void> {
  if (cameraIds.length === 0) return;
  const sb = service();
  const orgId = await qaOrgId(sb);
  await deleteOwnedQaCameras(sb, orgId, cameraIds);
}

/**
 * Set the QA org's `daily_volume` — the one number PM-432's recommended target
 * levels are sized from — and return whatever was on file, so a spec that
 * borrows it can put the baseline back in afterAll. Nothing seeds it: the
 * column has no default (migration 0083) and only onboarding's volume step and
 * `/api/par/volume` ever write it, so the QA baseline is normally null.
 */
export async function setQaOrgDailyVolume(value: number | null): Promise<number | null> {
  const sb = service();
  const orgId = await qaOrgId(sb);
  const { data, error } = await sb
    .from('organizations')
    .select('daily_volume')
    .eq('id', orgId)
    .single();
  if (error) throw new Error(error.message);
  // `daily_volume` is `numeric`; PostgREST hands numerics back as JSON numbers
  // today, but the restore has to survive either shape, so it is coerced.
  const previous = (data as { daily_volume: number | string | null }).daily_volume;
  const updated = await sb.from('organizations').update({ daily_volume: value }).eq('id', orgId);
  if (updated.error) throw new Error(updated.error.message);
  return previous === null ? null : Number(previous);
}

/**
 * Raise one pending target-level suggestion on a QA item and return its id.
 * Written through `propose_reorder_threshold` — the service-role-only RPC both
 * producers use (`lib/buy-agent/engine.ts`, `lib/par/tuning-sweep.ts`) — so the
 * row is exactly what a real sweep leaves: pending, org taken from the item,
 * any suggestion already pending on that item superseded. No tenant write can
 * make one: migration 0031 revokes INSERT on `reorder_threshold_proposals`
 * from authenticated, and the RPC refuses every caller but the service role.
 *
 * The RPC trusts the item's own organization, so the item is checked against
 * the QA org first. Hand the id to `deleteQaReorderProposals` afterwards.
 */
export async function createQaReorderProposal(
  inventoryItemId: string,
  suggestedValue: number,
  basis: Record<string, unknown>,
): Promise<string> {
  const sb = service();
  const orgId = await qaOrgId(sb);
  const item = await sb
    .from('inventory_items')
    .select('id')
    .eq('organization_id', orgId)
    .eq('id', inventoryItemId)
    .maybeSingle();
  if (item.error) throw new Error(item.error.message);
  if (!item.data) throw new Error(`item ${inventoryItemId} is not in the QA org`);
  const { data, error } = await sb.rpc('propose_reorder_threshold', {
    p_item: inventoryItemId,
    p_suggested: suggestedValue,
    p_basis: basis,
  });
  if (error) throw new Error(`propose_reorder_threshold failed: ${error.message}`);
  if (typeof data !== 'string') throw new Error('propose_reorder_threshold returned no id');
  return data;
}

/**
 * Hard-delete target-level suggestions a spec raised, pending or decided.
 * Org-scoped like every other helper here. (Deleting the item would cascade
 * them too; this keeps a spec's cleanup from depending on that.)
 */
export async function deleteQaReorderProposals(proposalIds: string[]): Promise<void> {
  if (proposalIds.length === 0) return;
  const sb = service();
  const orgId = await qaOrgId(sb);
  await sb
    .from('reorder_threshold_proposals')
    .delete()
    .eq('organization_id', orgId)
    .in('id', proposalIds);
}

function service(): SupabaseClient {
  return createClient(SUPA_URL, SUPA_SERVICE, {
    auth: { persistSession: false },
    // Node <22 has no global WebSocket; realtime-js needs a transport even
    // though we never use realtime (same workaround as helpers/foundation.ts).
    realtime: { transport: WebSocket as unknown as typeof globalThis.WebSocket },
  });
}

interface SessionTokens {
  access_token: string;
  refresh_token: string;
  [k: string]: unknown;
}

/** Password-grant sign-in via the Supabase auth REST endpoint. */
export async function signIn(email: string, password: string): Promise<SessionTokens> {
  const res = await fetch(`${SUPA_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPA_ANON },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    throw new Error(`QA sign-in failed for ${email}: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as SessionTokens;
}

/** The @supabase/ssr cookie (name, value) for a session — the app's auth shape. */
export function sessionCookie(session: SessionTokens): { name: string; value: string } {
  const projectRef = SUPA_URL.match(/https:\/\/([^.]+)\./)?.[1] ?? 'localhost';
  return {
    name: `sb-${projectRef}-auth-token`,
    value: `base64-${Buffer.from(JSON.stringify(session)).toString('base64')}`,
  };
}

/** Find-or-create an auth user with a fixed email + password. Returns the user id. */
async function ensureAuthUser(sb: SupabaseClient, email: string): Promise<string> {
  const created = await sb.auth.admin.createUser({
    email,
    password: QA_PASSWORD,
    email_confirm: true,
  });
  if (created.data.user) return created.data.user.id;
  // Already registered → sign in to recover the id (also proves the password
  // still matches; a drifted password should fail loudly here, not mid-suite).
  const session = await signIn(email, QA_PASSWORD);
  const userId = (session as { user?: { id?: string } }).user?.id;
  if (!userId) throw new Error(`could not resolve auth user id for ${email}`);
  return userId;
}

export interface QaOrg {
  orgId: string;
  adminUserId: string;
  staffUserId: string;
}

export async function ensureQaOrg(): Promise<QaOrg> {
  if (!qaConfigured()) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY and NEXT_PUBLIC_SUPABASE_ANON_KEY must be set to seed the QA org',
    );
  }
  const sb = service();

  // 1. Admin auth user, then the org via the SAME RPC onboarding uses — it is
  //    idempotent (returns the caller's existing org) and produces the
  //    canonical org shape (Unassigned room, vendor config) instead of a
  //    hand-rolled approximation.
  const adminUserId = await ensureAuthUser(sb, QA_ADMIN_EMAIL);
  const adminSession = await signIn(QA_ADMIN_EMAIL, QA_PASSWORD);
  const asAdmin = createClient(SUPA_URL, SUPA_ANON, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${adminSession.access_token}` } },
    realtime: { transport: WebSocket as unknown as typeof globalThis.WebSocket },
  });
  const rpc = await asAdmin.rpc('create_org_with_locations', {
    p_name: QA_ORG_NAME,
    p_vertical: 'other',
    p_location_names: ['QA Building'],
  });
  if (rpc.error) throw new Error(`create_org_with_locations failed: ${rpc.error.message}`);
  const orgId = rpc.data as string;

  // This stable fixture exercises camera/purchasing features. Pin Pro through
  // the real entitlement seam; trial status alone does not grant paid features.
  // Never change the plan of an unrelated org returned by an existing login.
  const org = await sb.from('organizations').select('name').eq('id', orgId).single();
  if (org.error || org.data?.name !== QA_ORG_NAME) {
    throw new Error('Refusing to set QA entitlements on an organization outside the QA fixture');
  }
  const entitlements = await sb.rpc('sync_billing_entitlements', {
    p_organization_id: orgId,
    p_plan: 'pro',
    p_extra_cameras: 0,
    p_force: false,
  });
  if (entitlements.error) {
    throw new Error(`QA Pro entitlement setup failed: ${entitlements.error.message}`);
  }

  // 1b. Keep the trial alive. The org was created once and the RPC stamped a
  //     30-day trial on it; after that window the authed layout sends every
  //     page to /billing/locked and the whole suite fails at once (nightly QA
  //     was red for weeks on exactly this). Re-assert the same shape the specs
  //     assume each run: still `trialing`, still cardless (billing.spec walks
  //     the checkout path), just never expired.
  const trialEndsAt = new Date(Date.now() + QA_TRIAL_DAYS_AHEAD * 86_400_000).toISOString();
  const trial = await sb
    .from('organizations')
    .update({ billing_status: 'trialing', trial_ends_at: trialEndsAt })
    .eq('id', orgId);
  if (trial.error) throw new Error(`QA org trial re-assert failed: ${trial.error.message}`);

  // 2. Staff user in the same org (found-or-created, forced into the QA org so
  //    a half-seeded prior run can't leave it stranded elsewhere).
  const staffUserId = await ensureAuthUser(sb, QA_STAFF_EMAIL);
  const staffRow = await sb.from('users').upsert(
    {
      id: staffUserId,
      organization_id: orgId,
      email: QA_STAFF_EMAIL,
      name: 'QA Staff',
      role: 'staff',
    },
    { onConflict: 'id' },
  );
  if (staffRow.error) throw new Error(`staff users upsert failed: ${staffRow.error.message}`);

  // 2b. Both accounts have finished the welcome tour. Completion lives in auth
  //     user_metadata (lib/tour/completion.ts), i.e. account history rather
  //     than repo state — the sidebar visual baseline once flipped with zero
  //     code change the day someone finished the tour on the shared admin.
  //     Pinning it makes the pixels a function of the code again.
  await markTourCompleted(sb, adminUserId);
  await markTourCompleted(sb, staffUserId);

  // 3. Settle the monitoring-notice acknowledgment, so camera setup and Camera
  //    settings show the one-line reprint reminder instead of the full posting
  //    step (PM-641) — same keys + shape as /api/signage/acknowledge, with the
  //    current notice version, so the QA org is not asked to post a changed one.
  const now = new Date().toISOString();
  const ack = await sb.from('org_settings').upsert(
    [
      { organization_id: orgId, key: SIGNAGE_ACK_KEY, value: now, updated_at: now },
      {
        organization_id: orgId,
        key: SIGNAGE_ACK_VERSION_KEY,
        value: MONITORING_NOTICE_VERSION,
        updated_at: now,
      },
    ],
    { onConflict: 'organization_id,key' },
  );
  if (ack.error) throw new Error(`signage ack upsert failed: ${ack.error.message}`);

  // 4. Baseline inventory: a QA room and two known items, found-or-created by
  //    name. Quantities are a BASELINE, not an assertion target — tests must
  //    not assume exact counts (other runs mutate them); they assert behavior.
  const roomId = await ensureRoom(sb, orgId, 'QA Pantry');
  await ensureItem(sb, orgId, roomId, 'QA Gloves', 12, 5);
  await ensureItem(sb, orgId, roomId, 'QA Paper Towels', 3, 6);

  return { orgId, adminUserId, staffUserId };
}

async function markTourCompleted(sb: SupabaseClient, userId: string): Promise<void> {
  // Explicit test-only tour and consent setup keeps unrelated QA journeys focused.
  const { error } = await sb.auth.admin.updateUserById(userId, {
    user_metadata: {
      [TOUR_COMPLETED_KEY]: QA_TOUR_COMPLETED_AT,
      ...legalConsentMetadata(LEGAL_CONSENT_VERSION, new Date().toISOString()),
    },
  });
  if (error) throw new Error(`tour completion pin failed for ${userId}: ${error.message}`);
}

async function ensureRoom(sb: SupabaseClient, orgId: string, name: string): Promise<string> {
  const existing = await sb
    .from('rooms')
    .select('id')
    .eq('organization_id', orgId)
    .eq('name', name)
    .maybeSingle();
  if (existing.data?.id) return existing.data.id as string;

  const loc = await sb
    .from('locations')
    .select('id')
    .eq('organization_id', orgId)
    .limit(1)
    .maybeSingle();
  if (!loc.data?.id) throw new Error('QA org has no building to attach a room to');
  const created = await sb
    .from('rooms')
    .insert({ organization_id: orgId, location_id: loc.data.id, name })
    .select('id')
    .single();
  if (created.error) throw new Error(`room insert failed: ${created.error.message}`);
  return created.data.id as string;
}

/**
 * Find-or-create an item in the QA Pantry by display name; returns its id. For
 * specs that need a real row to ground a tool call (a rec, an invoice line) —
 * name it per run and hand it to `deleteQaItemsByName` afterwards.
 */
export async function ensureQaItem(
  displayName: string,
  quantity: number,
  reorderPoint: number,
): Promise<string> {
  const sb = service();
  const orgId = await qaOrgId(sb);
  const roomId = await ensureRoom(sb, orgId, 'QA Pantry');
  return ensureItem(sb, orgId, roomId, displayName, quantity, reorderPoint);
}

async function ensureItem(
  sb: SupabaseClient,
  orgId: string,
  roomId: string,
  displayName: string,
  quantity: number,
  reorderPoint: number,
): Promise<string> {
  const existing = await sb
    .from('inventory_items')
    .select('id')
    .eq('organization_id', orgId)
    .eq('display_name', displayName)
    .is('removed_at', null)
    .maybeSingle();
  if (existing.data?.id) return existing.data.id as string;

  const canonical = await sb
    .from('canonical_items')
    .insert({ canonical_name: displayName, vertical: 'other', category: 'consumable' })
    .select('id')
    .single();
  if (canonical.error) throw new Error(`canonical insert failed: ${canonical.error.message}`);
  const item = await sb
    .from('inventory_items')
    .insert({
      organization_id: orgId,
      canonical_item_id: canonical.data.id,
      display_name: displayName,
      quantity_on_hand: quantity,
      reorder_point: reorderPoint,
      room_id: roomId,
    })
    .select('id')
    .single();
  if (item.error) throw new Error(`item insert failed: ${item.error.message}`);
  return item.data.id as string;
}
