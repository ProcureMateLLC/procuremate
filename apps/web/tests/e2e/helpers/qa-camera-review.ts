import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import {
  isVerifiedCompletedAttempt,
  sameQaCameraOwner,
  type QaCameraOwner,
} from './qa-camera-fixture';
import {
  parseQaReviewFixture,
  reviewTeardownPlan,
  type QaReviewFixture,
  type QaReviewSnapshot,
  type takeReading,
} from './qa-camera-review-fixture';
import { QA_ADMIN_EMAIL, qaOrgId, qaServiceClient } from './qa-org';

const repository = 'ProcureMateLLC/procuremate';
const githubOwner = z.object({
  kind: z.literal('github'),
  runId: z.string().regex(/^[1-9]\d{0,19}$/),
  attempt: z.coerce.number().int().positive(),
});
const parsedOwner = githubOwner.safeParse({
  kind: 'github',
  runId: process.env.GITHUB_RUN_ID,
  attempt: process.env.GITHUB_RUN_ATTEMPT,
});
const owner: QaCameraOwner =
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.GITHUB_REPOSITORY === repository &&
  parsedOwner.success
    ? parsedOwner.data
    : { kind: 'local', executionId: randomUUID() };

const idSchema = z.object({ id: z.string().uuid() });
const idsSchema = z.array(idSchema);
const cameraSchema = idSchema.extend({
  organization_id: z.string().uuid(),
  room_id: z.string().uuid(),
  connection_type: z.string(),
  agent_id: z.string().nullable(),
  agent_ref: z.string().nullable(),
  ip_address: z.string().nullable(),
  rtsp_url: z.string().nullable(),
  device_info: z.unknown(),
});
const readingsSchema = z.array(
  idSchema.extend({
    organization_id: z.string().uuid(),
    camera_id: z.string().uuid(),
    source_room_id: z.string().nullable(),
    status: z.string(),
    summary: z.unknown(),
  }),
);
const itemsSchema = z.array(
  idSchema.extend({ organization_id: z.string().uuid(), room_id: z.string().uuid() }),
);
const changesSchema = z.array(
  idSchema.extend({
    organization_id: z.string().uuid(),
    inventory_item_id: z.string().uuid(),
    inference_result_id: z.string().nullable(),
    undo_of_change_id: z.string().nullable(),
  }),
);

interface QaReviewBaseline {
  id: string;
  canonicalItemId: string;
  quantity: number;
  unit: string | null;
  roomId: string;
  name: string;
}

export interface QaReviewBay {
  orgId: string;
  roomId: string;
  roomName: string;
  cameraId: string;
  run: string;
  adminUserId: string;
  baselineGloves: QaReviewBaseline;
  baselinePaperTowels: QaReviewBaseline;
}

function checkedCount(result: { count: number | null; error: { message: string } | null }): number {
  if (result.error) throw new Error(`QA review history check failed: ${result.error.message}`);
  if (result.count === null)
    throw new Error('Refusing to clean a QA review bay with missing counts');
  return result.count;
}

function checkDeleted(
  result: { data: unknown; error: { message: string } | null },
  expectedIds: string[],
  subject: string,
): void {
  if (result.error) throw new Error(`QA review ${subject} cleanup failed: ${result.error.message}`);
  const removed = idsSchema.parse(result.data).map((row) => row.id);
  if (removed.length !== expectedIds.length || expectedIds.some((id) => !removed.includes(id))) {
    throw new Error(`QA review ${subject} changed concurrently or did not delete every fixture`);
  }
}

async function loadSnapshot(
  sb: SupabaseClient,
  organizationId: string,
  cameraId: string,
): Promise<QaReviewSnapshot | null> {
  const cameraResult = await sb
    .from('cameras')
    .select(
      'id, organization_id, room_id, connection_type, agent_id, agent_ref, ip_address, rtsp_url, device_info',
    )
    .eq('organization_id', organizationId)
    .eq('id', cameraId)
    .maybeSingle();
  if (cameraResult.error)
    throw new Error(`QA review camera lookup failed: ${cameraResult.error.message}`);
  if (!cameraResult.data) return null;
  const camera = cameraSchema.parse(cameraResult.data);
  const [room, readings, items, events, stockReviews, ownedFixture] = await Promise.all([
    sb
      .from('rooms')
      .select('name')
      .eq('organization_id', organizationId)
      .eq('id', camera.room_id)
      .single(),
    sb
      .from('inference_results')
      .select('id, organization_id, camera_id, source_room_id, status, summary', {
        count: 'exact',
      })
      .eq('organization_id', organizationId)
      .eq('camera_id', cameraId),
    sb
      .from('inventory_items')
      .select('id, organization_id, room_id', { count: 'exact' })
      .eq('organization_id', organizationId)
      .eq('room_id', camera.room_id),
    sb
      .from('camera_events')
      .select('id', { head: true, count: 'exact' })
      .eq('organization_id', organizationId)
      .eq('camera_id', cameraId),
    sb
      .from('camera_stock_reviews')
      .select('id', { head: true, count: 'exact' })
      .eq('organization_id', organizationId)
      .eq('camera_id', cameraId),
    // Recheck ownership without depending on the retired credential column.
    sb
      .from('cameras')
      .select('id', { head: true, count: 'exact' })
      .eq('organization_id', organizationId)
      .eq('id', cameraId),
  ]);
  if (room.error) throw new Error(`QA review room lookup failed: ${room.error.message}`);
  const roomName = z.object({ name: z.string() }).parse(room.data).name;
  const readingCount = checkedCount(readings);
  const itemCount = checkedCount(items);
  const readingRows = readingsSchema.parse(readings.data);
  const itemRows = itemsSchema.parse(items.data);
  if (readingCount !== readingRows.length || itemCount !== itemRows.length) {
    throw new Error('Refusing to clean a QA review bay with truncated history');
  }
  if (checkedCount(ownedFixture) !== 1) {
    throw new Error('Refusing to clean a QA review bay with changed ownership');
  }
  const changeColumns =
    'id, organization_id, inventory_item_id, inference_result_id, undo_of_change_id';
  // These are independent reads: filtering both by bay item would hide a reading
  // that accidentally changed inventory outside this bay.
  const [changes, linkedChanges] = await Promise.all([
    itemRows.length
      ? sb
          .from('inventory_changes')
          .select(changeColumns, { count: 'exact' })
          .eq('organization_id', organizationId)
          .in(
            'inventory_item_id',
            itemRows.map((row) => row.id),
          )
      : Promise.resolve({ data: [], count: 0, error: null }),
    readingRows.length
      ? sb
          .from('inventory_changes')
          .select(changeColumns, { count: 'exact' })
          .eq('organization_id', organizationId)
          .in(
            'inference_result_id',
            readingRows.map((row) => row.id),
          )
      : Promise.resolve({ data: [], count: 0, error: null }),
  ]);
  const mapChanges = (data: unknown) =>
    changesSchema.parse(data).map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      inventoryItemId: row.inventory_item_id,
      inferenceResultId: row.inference_result_id,
      undoOfChangeId: row.undo_of_change_id,
    }));
  return {
    id: camera.id,
    organizationId: camera.organization_id,
    roomId: camera.room_id,
    roomName,
    connectionType: camera.connection_type,
    agentId: camera.agent_id,
    agentRef: camera.agent_ref,
    ipAddress: camera.ip_address,
    rtspUrl: camera.rtsp_url,
    fixture: parseQaReviewFixture(camera.device_info),
    readings: readingRows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      cameraId: row.camera_id,
      sourceRoomId: row.source_room_id,
      status: row.status,
      fixtureCameraId: z.object({ qa_camera_fixture: z.unknown() }).safeParse(row.summary).data
        ?.qa_camera_fixture,
    })),
    readingCount,
    items: itemRows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      roomId: row.room_id,
    })),
    itemCount,
    changes: mapChanges(changes.data),
    changeCount: checkedCount(changes),
    linkedChanges: mapChanges(linkedChanges.data),
    linkedChangeCount: checkedCount(linkedChanges),
    eventCount: checkedCount(events),
    stockReviewCount: checkedCount(stockReviews),
  };
}

async function deleteReviewBay(
  sb: SupabaseClient,
  organizationId: string,
  cameraId: string,
  expected: QaReviewFixture,
): Promise<void> {
  const snapshot = await loadSnapshot(sb, organizationId, cameraId);
  if (!snapshot) return;
  const plan = reviewTeardownPlan(snapshot, { organizationId, cameraId, fixture: expected });
  // One statement is required: correction rows have a NO ACTION self-reference
  // to the original change. The complete snapshot is checked before any delete.
  if (plan.changeIds.length) {
    checkDeleted(
      // eslint-disable-next-line no-restricted-syntax -- Service-only teardown of the complete, validated QA bay history.
      await sb
        .from('inventory_changes')
        .delete()
        .eq('organization_id', organizationId)
        .in('inventory_item_id', plan.itemIds)
        .in('id', plan.changeIds)
        .select('id'),
      plan.changeIds,
      'stock changes',
    );
  }
  if (plan.readingIds.length) {
    checkDeleted(
      await sb
        .from('inference_results')
        .delete()
        .eq('organization_id', organizationId)
        .eq('camera_id', cameraId)
        .eq('source_room_id', plan.roomId)
        .in('id', plan.readingIds)
        .in('status', ['needs_review', 'approved', 'rejected', 'discarded'])
        .contains('summary', { qa_camera_fixture: cameraId })
        .select('id'),
      plan.readingIds,
      'readings',
    );
  }
  checkDeleted(
    await sb
      .from('cameras')
      .delete()
      .eq('organization_id', organizationId)
      .eq('id', cameraId)
      .eq('room_id', plan.roomId)
      .eq('connection_type', 'webcam')
      .is('agent_id', null)
      .is('agent_ref', null)
      .is('ip_address', null)
      .is('rtsp_url', null)
      .contains('device_info', { qa_camera_fixture: expected })
      .select('id'),
    [cameraId],
    'camera',
  );
  if (plan.itemIds.length) {
    checkDeleted(
      // eslint-disable-next-line no-restricted-syntax -- Service-only cleanup of the validated, disposable QA bay's items.
      await sb
        .from('inventory_items')
        .delete()
        .eq('organization_id', organizationId)
        .eq('room_id', plan.roomId)
        .in('id', plan.itemIds)
        .select('id'),
      plan.itemIds,
      'items',
    );
  }
  checkDeleted(
    await sb
      .from('rooms')
      .delete()
      .eq('organization_id', organizationId)
      .eq('id', plan.roomId)
      .eq('name', expected.roomName)
      .select('id'),
    [plan.roomId],
    'room',
  );
}

/** Only the serialized QA job can reclaim a GitHub-confirmed completed attempt. */
async function recoverReviewBays(sb: SupabaseClient, organizationId: string): Promise<void> {
  if (owner.kind !== 'github') return;
  const result = await sb
    .from('cameras')
    .select('id, device_info', { count: 'exact' })
    .eq('organization_id', organizationId)
    .contains('device_info', { qa_camera_fixture: { suite: 'camera-review-v1', repository } });
  const count = checkedCount(result);
  const rows = z.array(idSchema.extend({ device_info: z.unknown() })).parse(result.data);
  if (count !== rows.length) throw new Error('Refusing truncated QA review fixture lookup');
  for (const row of rows) {
    const fixture = parseQaReviewFixture(row.device_info);
    if (fixture?.owner.kind !== 'github' || sameQaCameraOwner(fixture.owner, owner)) continue;
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw new Error('GITHUB_TOKEN is required to verify a prior QA review run');
    const response = await fetch(
      `https://api.github.com/repos/${repository}/actions/runs/${fixture.owner.runId}/attempts/${fixture.owner.attempt}`,
      {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new Error(`Could not verify prior QA review attempt (HTTP ${response.status})`);
    const attempt: unknown = await response.json();
    if (
      isVerifiedCompletedAttempt(fixture.owner, owner, attempt, [
        '.github/workflows/test.yml',
        '.github/workflows/qa-nightly.yml',
      ])
    ) {
      await deleteReviewBay(sb, organizationId, row.id, fixture);
    }
  }
}

async function baselineItem(
  sb: SupabaseClient,
  orgId: string,
  roomId: string,
  name: string,
): Promise<QaReviewBaseline> {
  const result = await sb
    .from('inventory_items')
    .select('id, canonical_item_id, quantity_on_hand, unit, room_id, display_name')
    .eq('organization_id', orgId)
    .eq('room_id', roomId)
    .eq('display_name', name)
    .is('removed_at', null)
    .single();
  if (result.error) throw new Error(`QA review baseline lookup failed: ${result.error.message}`);
  const row = idSchema
    .extend({
      canonical_item_id: z.string().uuid(),
      quantity_on_hand: z.number(),
      unit: z.string().nullable(),
      room_id: z.string().uuid(),
      display_name: z.string(),
    })
    .parse(result.data);
  return {
    id: row.id,
    canonicalItemId: row.canonical_item_id,
    quantity: row.quantity_on_hand,
    unit: row.unit,
    roomId: row.room_id,
    name: row.display_name,
  };
}

/** Seed only an isolated room and a paused browser fixture; never change billing or canonicals. */
export async function seedReviewBay(run: string): Promise<QaReviewBay> {
  const fixture = parseQaReviewFixture({
    qa_camera_fixture: {
      suite: 'camera-review-v1',
      repository,
      roomName: `QA Review Bay ${run}`,
      owner,
    },
  })!;
  const sb = qaServiceClient();
  const orgId = await qaOrgId(sb);
  await recoverReviewBays(sb, orgId);
  const [pantryResult, adminResult] = await Promise.all([
    sb
      .from('rooms')
      .select('id, location_id')
      .eq('organization_id', orgId)
      .eq('name', 'QA Pantry')
      .single(),
    sb.from('users').select('id').eq('organization_id', orgId).eq('email', QA_ADMIN_EMAIL).single(),
  ]);
  if (pantryResult.error)
    throw new Error(`QA review pantry lookup failed: ${pantryResult.error.message}`);
  if (adminResult.error)
    throw new Error(`QA review admin lookup failed: ${adminResult.error.message}`);
  const pantry = idSchema.extend({ location_id: z.string().uuid() }).parse(pantryResult.data);
  const adminUserId = idSchema.parse(adminResult.data).id;
  const [baselineGloves, baselinePaperTowels] = await Promise.all([
    baselineItem(sb, orgId, pantry.id, 'QA Gloves'),
    baselineItem(sb, orgId, pantry.id, 'QA Paper Towels'),
  ]);
  const roomResult = await sb
    .from('rooms')
    .insert({
      organization_id: orgId,
      location_id: pantry.location_id,
      name: fixture.roomName,
    })
    .select('id')
    .single();
  if (roomResult.error)
    throw new Error(`QA review room insert failed: ${roomResult.error.message}`);
  const roomId = idSchema.parse(roomResult.data).id;
  try {
    const now = new Date().toISOString();
    const cameraResult = await sb
      .from('cameras')
      .insert({
        organization_id: orgId,
        room_id: roomId,
        connection_type: 'webcam',
        status: 'paused',
        device_info: { qa_camera_fixture: fixture },
        last_seen_at: now,
        frame_egress_acknowledged_at: now,
        frame_egress_acknowledged_by: adminUserId,
      })
      .select('id')
      .single();
    if (cameraResult.error)
      throw new Error(`QA review camera insert failed: ${cameraResult.error.message}`);
    const cameraId = idSchema.parse(cameraResult.data).id;
    return {
      orgId,
      roomId,
      roomName: fixture.roomName,
      cameraId,
      run,
      adminUserId,
      baselineGloves,
      baselinePaperTowels,
    };
  } catch (error) {
    // If the insert response was lost, its camera may exist. Never delete a room
    // unless this exact newly inserted room is still empty.
    const [cameras, items, readings] = await Promise.all([
      sb
        .from('cameras')
        .select('id', { head: true, count: 'exact' })
        .eq('organization_id', orgId)
        .eq('room_id', roomId),
      sb
        .from('inventory_items')
        .select('id', { head: true, count: 'exact' })
        .eq('organization_id', orgId)
        .eq('room_id', roomId),
      sb
        .from('inference_results')
        .select('id', { head: true, count: 'exact' })
        .eq('organization_id', orgId)
        .eq('source_room_id', roomId),
    ]);
    if ([cameras, items, readings].some((result) => checkedCount(result) !== 0)) {
      throw new Error('Refusing to clean a QA review bay after an uncertain camera insert', {
        cause: error,
      });
    }
    checkDeleted(
      await sb
        .from('rooms')
        .delete()
        .eq('organization_id', orgId)
        .eq('id', roomId)
        .eq('name', fixture.roomName)
        .eq('location_id', pantry.location_id)
        .select('id'),
      [roomId],
      'new empty room',
    );
    throw error;
  }
}

export async function seedBayItem({
  bay,
  name,
  quantity,
  unit,
}: {
  bay: QaReviewBay;
  name: string;
  quantity: number;
  unit: string;
}): Promise<{ id: string; created_at: string }> {
  if (!name.includes(bay.run)) throw new Error('QA review item name must include the unique run');
  // eslint-disable-next-line no-restricted-syntax -- Seed an isolated QA bay row without application side effects or a new shared product.
  const result = await qaServiceClient()
    .from('inventory_items')
    .insert({
      organization_id: bay.orgId,
      room_id: bay.roomId,
      canonical_item_id: bay.baselineGloves.canonicalItemId,
      display_name: name,
      quantity_on_hand: quantity,
      unit,
      reorder_point: 0,
      created_at: new Date(Date.now() - 10 * 60_000).toISOString(),
    })
    .select('id, created_at')
    .single();
  if (result.error) throw new Error(`QA review item insert failed: ${result.error.message}`);
  return idSchema.extend({ created_at: z.string().datetime({ offset: true }) }).parse(result.data);
}

export async function seedReading(
  bay: QaReviewBay,
  row: ReturnType<typeof takeReading>,
  itemCreatedAt: string,
): Promise<string> {
  if (
    row.organization_id !== bay.orgId ||
    row.camera_id !== bay.cameraId ||
    row.source_room_id !== bay.roomId ||
    row.summary.qa_camera_fixture !== bay.cameraId
  ) {
    throw new Error('Refusing to seed a reading outside its QA review bay');
  }
  const capturedAt = new Date(Date.parse(itemCreatedAt) + 1_000).toISOString();
  const createdAt = new Date(Date.parse(capturedAt) + 3_000).toISOString();
  const result = await qaServiceClient()
    .from('inference_results')
    .insert({ ...row, captured_at: capturedAt, created_at: createdAt })
    .select('id')
    .single();
  if (result.error) throw new Error(`QA review reading insert failed: ${result.error.message}`);
  return idSchema.parse(result.data).id;
}

/** Normal teardown and verified recovery share the same complete history guard. */
export async function teardownReviewBay(cameraId: string): Promise<void> {
  const sb = qaServiceClient();
  const orgId = await qaOrgId(sb);
  const result = await sb
    .from('cameras')
    .select('device_info')
    .eq('organization_id', orgId)
    .eq('id', cameraId)
    .maybeSingle();
  if (result.error) throw new Error(`QA review teardown lookup failed: ${result.error.message}`);
  if (!result.data) return;
  const fixture = parseQaReviewFixture(
    z.object({ device_info: z.unknown() }).parse(result.data).device_info,
  );
  if (!fixture || !sameQaCameraOwner(fixture.owner, owner)) {
    throw new Error('Refusing to clean a QA review bay owned by another execution');
  }
  await deleteReviewBay(sb, orgId, cameraId, fixture);
}
