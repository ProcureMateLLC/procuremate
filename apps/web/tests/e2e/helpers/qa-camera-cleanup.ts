import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import {
  canRecoverQaCamera,
  deleteDisposableQaCamera,
  parseQaCameraFixture,
  sameQaCameraOwner,
  type QaCameraCleanupStore,
  type QaCameraFixture,
  type QaCameraOwner,
} from './qa-camera-fixture';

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

export function qaCameraFixture(roomName: string): QaCameraFixture {
  return parseQaCameraFixture({
    qa_camera_fixture: { suite: 'argus-camera-v1', repository, roomName, owner },
  })!;
}

const cameraSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  room_id: z.string(),
  connection_type: z.string(),
  agent_id: z.string().nullable(),
  agent_ref: z.string().nullable(),
  ip_address: z.string().nullable(),
  rtsp_url: z.string().nullable(),
  device_info: z.unknown(),
});
const questionsSchema = z.array(
  z.object({ id: z.string(), status: z.string(), summary: z.unknown() }),
);
const idsSchema = z.array(z.object({ id: z.string() }));

function checkedCount(result: { count: number | null; error: { message: string } | null }): number {
  if (result.error) throw new Error(`QA camera history check failed: ${result.error.message}`);
  if (result.count === null) throw new Error('QA camera history count missing');
  return result.count;
}

function cleanupStore(sb: SupabaseClient, organizationId: string): QaCameraCleanupStore {
  return {
    async load(id) {
      const { data, error } = await sb
        .from('cameras')
        .select(
          'id, organization_id, room_id, connection_type, agent_id, agent_ref, ip_address, rtsp_url, device_info',
        )
        .eq('organization_id', organizationId)
        .eq('id', id)
        .maybeSingle();
      if (error) throw new Error(`QA camera lookup failed: ${error.message}`);
      if (!data) return null;
      const camera = cameraSchema.parse(data);
      const [room, questions, events, stockReviews, ownedFixture] = await Promise.all([
        sb
          .from('rooms')
          .select('name')
          .eq('organization_id', organizationId)
          .eq('id', camera.room_id)
          .single(),
        sb
          .from('inference_results')
          .select('id, status, summary', { count: 'exact' })
          .eq('organization_id', organizationId)
          .eq('camera_id', id),
        sb
          .from('camera_events')
          .select('id', { head: true, count: 'exact' })
          .eq('organization_id', organizationId)
          .eq('camera_id', id),
        sb
          .from('camera_stock_reviews')
          .select('id', { head: true, count: 'exact' })
          .eq('organization_id', organizationId)
          .eq('camera_id', id),
        sb
          .from('cameras')
          .select('id', { head: true, count: 'exact' })
          .eq('organization_id', organizationId)
          .eq('id', id),
      ]);
      if (room.error) throw new Error(`QA room lookup failed: ${room.error.message}`);
      const roomName = z.object({ name: z.string() }).parse(room.data).name;
      const questionCount = checkedCount(questions);
      const rows = questionsSchema.parse(questions.data);
      if (questionCount !== rows.length) throw new Error('Refusing truncated QA camera history');
      if (checkedCount(ownedFixture) !== 1)
        throw new Error('Refusing QA camera with changed ownership');
      const stockChangeCount = rows.length
        ? checkedCount(
            await sb
              .from('inventory_changes')
              .select('id', { head: true, count: 'exact' })
              .eq('organization_id', organizationId)
              .in(
                'inference_result_id',
                rows.map((row) => row.id),
              ),
          )
        : 0;
      return {
        id,
        organizationId: camera.organization_id,
        roomId: camera.room_id,
        roomName,
        connectionType: camera.connection_type,
        agentId: camera.agent_id,
        agentRef: camera.agent_ref,
        ipAddress: camera.ip_address,
        rtspUrl: camera.rtsp_url,
        fixture: parseQaCameraFixture(camera.device_info),
        questions: rows.map((row) => ({
          id: row.id,
          status: row.status,
          fixtureCameraId: z
            .object({ qa_camera_fixture: z.string().optional() })
            .safeParse(row.summary).data?.qa_camera_fixture,
        })),
        eventCount: checkedCount(events),
        stockReviewCount: checkedCount(stockReviews),
        stockChangeCount,
      };
    },
    async deleteQuestions(camera, ids) {
      const { data, error } = await sb
        .from('inference_results')
        .delete()
        .eq('organization_id', organizationId)
        .eq('camera_id', camera.id)
        .in('id', ids)
        .in('status', ['needs_review', 'discarded'])
        .contains('summary', { qa_camera_fixture: camera.id })
        .select('id');
      if (error) throw new Error(`QA question cleanup failed: ${error.message}`);
      return idsSchema.parse(data).map((row) => row.id);
    },
    async deleteCamera(camera) {
      const { data, error } = await sb
        .from('cameras')
        .delete()
        .eq('organization_id', organizationId)
        .eq('id', camera.id)
        .eq('room_id', camera.roomId)
        .eq('connection_type', 'webcam')
        .is('agent_id', null)
        .is('agent_ref', null)
        .is('ip_address', null)
        .is('rtsp_url', null)
        .contains('device_info', { qa_camera_fixture: camera.fixture })
        .select('id');
      if (error) throw new Error(`QA camera cleanup failed: ${error.message}`);
      const removed = idsSchema.parse(data);
      return removed.length === 1 && removed[0]?.id === camera.id;
    },
  };
}

/** Run only in the existing serialized QA job; unverified or live attempts are never reclaimed. */
export async function recoverQaCameraFixtures(
  sb: SupabaseClient,
  organizationId: string,
): Promise<void> {
  if (owner.kind !== 'github') return;
  const { data, error, count } = await sb
    .from('cameras')
    .select('id, device_info', { count: 'exact' })
    .eq('organization_id', organizationId)
    .contains('device_info', { qa_camera_fixture: { suite: 'argus-camera-v1', repository } });
  if (error) throw new Error(`QA fixture recovery lookup failed: ${error.message}`);
  const rows = z.array(z.object({ id: z.string(), device_info: z.unknown() })).parse(data);
  if (count !== rows.length) throw new Error('Refusing truncated QA fixture lookup');
  for (const row of rows) {
    const fixture = parseQaCameraFixture(row.device_info);
    if (!fixture || fixture.owner.kind !== 'github' || sameQaCameraOwner(fixture.owner, owner))
      continue;
    const token = process.env.GITHUB_TOKEN;
    if (!token) throw new Error('GITHUB_TOKEN is required to verify a prior QA camera run');
    const response = await fetch(
      `https://api.github.com/repos/${repository}/actions/runs/${fixture.owner.runId}/attempts/${fixture.owner.attempt}`,
      {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new Error(`Could not verify prior QA attempt (HTTP ${response.status})`);
    const run: unknown = await response.json();
    if (canRecoverQaCamera(fixture, owner, run)) {
      await deleteDisposableQaCamera(
        cleanupStore(sb, organizationId),
        organizationId,
        row.id,
        fixture,
      );
    }
  }
}

export async function deleteOwnedQaCameras(
  sb: SupabaseClient,
  organizationId: string,
  ids: string[],
): Promise<void> {
  const io = cleanupStore(sb, organizationId);
  for (const id of ids) {
    const camera = await io.load(id);
    if (!camera) continue;
    if (!camera.fixture || !sameQaCameraOwner(camera.fixture.owner, owner))
      throw new Error("Refusing another run's QA camera");
    await deleteDisposableQaCamera(io, organizationId, id, camera.fixture);
  }
}
