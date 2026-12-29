import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadCameraLiveActivity } from '../live-activity-load';

const org = 'org-1';
const now = new Date('2026-10-11T04:00:00Z');
const at = '2026-10-11T03:59:55Z';
const signal = new AbortController().signal;
const policy = { minimumVersion: '0.3.4', hostedInferenceEnabled: true };
type Row = Record<string, unknown>;
interface Read {
  table: string;
  filters: { key: string; value: unknown; kind: 'eq' | 'in' | 'is' | 'gte' }[];
  limit: number;
  embeddedLimits: Record<string, number>;
  columns: string;
  signal?: AbortSignal;
}
const camera = (id = 'cam-1'): Row => ({
  id,
  organization_id: org,
  room_id: 'room-1',
  status: 'active',
  connection_type: 'rtsp',
  frame_egress_acknowledged_at: at,
  frame_egress_acknowledged_by: 'owner',
  frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
  agent_ref: 'agent-1',
  created_at: at,
  last_seen_at: at,
  last_capture_failure_at: null,
  last_capture_failure_reason: null,
  device_info: {},
});
const result = (id = 'result-1', cameraId = 'cam-1'): Row => ({
  id,
  camera_id: cameraId,
  organization_id: org,
  source_room_id: 'room-1',
  captured_at: at,
  created_at: at,
  status: 'needs_review',
  summary: { contract: 'semantic-v1', event_type: 'shelf_change' },
  thumbnail_path: null,
  pending_deltas: [
    {
      class_name: 'Listerine',
      inventory_item_id: 'item-1',
      quantity: -1,
      confidence: 0.8,
      matched: true,
    },
  ],
});

function database(overrides: Record<string, Row[]> = {}, failTable?: string) {
  const tables: Record<string, Row[]> = {
    cameras: [camera()],
    agents: [
      {
        id: 'agent-1',
        organization_id: org,
        status: 'paired',
        agent_version: '0.3.10',
        last_heartbeat_at: at,
      },
    ],
    rooms: [{ id: 'room-1', organization_id: org, name: 'Pantry' }],
    inference_results: [result()],
    inventory_changes: [
      {
        id: 'change-1',
        organization_id: org,
        inference_result_id: 'result-1',
        inventory_item_id: 'item-1',
        quantity_delta: 2,
        created_at: at,
        undo_of_change_id: null,
      },
    ],
    inventory_items: [{ id: 'item-1', organization_id: org, display_name: 'Listerine' }],
    ...overrides,
  };
  const reads: Read[] = [];
  const from = vi.fn((table: string) => {
    const read: Read = { table, filters: [], limit: Infinity, embeddedLimits: {}, columns: '' };
    reads.push(read);
    const matches = (row: Row, prefix = '') =>
      read.filters
        .filter(({ key }) => (prefix ? key.startsWith(`${prefix}.`) : !key.includes('.')))
        .every(({ key, value, kind }) => {
          const actual = row[prefix ? key.slice(prefix.length + 1) : key];
          return kind === 'in'
            ? (value as unknown[]).includes(actual)
            : kind === 'gte'
              ? String(actual) >= String(value)
              : actual === value;
        });
    const query = {
      select: (columns: string) => {
        read.columns = columns;
        return query;
      },
      eq: (key: string, value: unknown) => {
        read.filters.push({ key, value, kind: 'eq' });
        return query;
      },
      in: (key: string, value: unknown[]) => {
        read.filters.push({ key, value, kind: 'in' });
        return query;
      },
      is: (key: string, value: unknown) => {
        read.filters.push({ key, value, kind: 'is' });
        return query;
      },
      gte: (key: string, value: unknown) => {
        read.filters.push({ key, value, kind: 'gte' });
        return query;
      },
      order: () => query,
      limit: (limit: number, options?: { referencedTable: string }) => {
        if (options) read.embeddedLimits[options.referencedTable] = limit;
        else read.limit = limit;
        return query;
      },
      abortSignal: (value: AbortSignal) => {
        read.signal = value;
        return query;
      },
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve({
          data: (tables[table] ?? [])
            .filter((row) => matches(row))
            .slice(0, read.limit)
            .map((row) => {
              if (!read.columns.includes('recent:inference_results')) return row;
              const related =
                tables.inference_results?.filter((result) => result.camera_id === row.id) ?? [];
              return {
                ...row,
                recent: related
                  .filter((result) => matches(result, 'recent'))
                  .slice(0, read.embeddedLimits.recent),
                latest: related
                  .filter((result) => matches(result, 'latest'))
                  .slice(0, read.embeddedLimits.latest),
              };
            }),
          error: table === failTable ? { message: 'Read unavailable' } : null,
        }).then(resolve),
    };
    // No mutation, storage, capture or inference methods are present.
    return query;
  });
  return { sb: { from } as unknown as Pick<SupabaseClient<Database>, 'from'>, reads };
}

describe('camera live activity metadata read', () => {
  it('scopes every bounded read to the session org, including ledger, undo and item names', async () => {
    const { sb, reads } = database();
    const data = await loadCameraLiveActivity(sb, org, ['cam-1'], policy, signal, now);
    expect(data?.cameras[0]?.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ state: 'pending', quantity: -1 }),
        expect.objectContaining({ state: 'confirmed', quantity: 2 }),
      ]),
    );
    for (const read of reads) {
      expect(read.filters).toContainEqual({ key: 'organization_id', value: org, kind: 'eq' });
      expect(read.limit).toBeLessThanOrEqual(101);
      expect(read.signal).toBe(signal);
      expect(read.columns).not.toMatch(/snapshot_url|thumbnail_url|video_reference|credentials/);
    }
    expect(JSON.stringify(data)).not.toMatch(/summary|pending_deltas|thumbnail/);
  });
  it('refuses foreign or removed camera IDs before reading their results', async () => {
    for (const row of [
      { ...camera(), organization_id: 'foreign' },
      { ...camera(), device_info: { removed_at: at } },
    ]) {
      const { sb, reads } = database({ cameras: [row] });
      expect(await loadCameraLiveActivity(sb, org, ['cam-1'], policy, signal, now)).toBeNull();
      expect(reads.map((read) => read.table)).toEqual(['cameras']);
    }
  });
  it('batches cameras with independent recent-result limits and excludes another room’s old result', async () => {
    const { sb, reads } = database({
      cameras: [camera(), camera('cam-2')],
      inference_results: [
        result(),
        result('result-2', 'cam-2'),
        { ...result('old-room'), source_room_id: 'old-room' },
      ],
    });
    const data = await loadCameraLiveActivity(sb, org, ['cam-1', 'cam-2'], policy, signal, now);
    expect(data?.cameras.map((entry) => entry.cameraId)).toEqual(['cam-1', 'cam-2']);
    expect(data?.cameras[1]?.events).toEqual([expect.objectContaining({ resultId: 'result-2' })]);
    expect(data?.cameras[0]?.events.every((event) => event.resultId === 'result-1')).toBe(true);
    expect(reads.filter((read) => read.table === 'inference_results')).toHaveLength(0);
    expect(reads[0]?.embeddedLimits).toEqual({ recent: 6, latest: 1 });
    expect(reads[0]?.filters).toEqual(
      expect.arrayContaining([
        { key: 'recent.organization_id', value: org, kind: 'eq' },
        { key: 'latest.organization_id', value: org, kind: 'eq' },
        { key: 'recent.captured_at', value: '2026-10-11T03:58:00.000Z', kind: 'gte' },
        { key: 'recent.created_at', value: '2026-10-11T03:58:00.000Z', kind: 'gte' },
      ]),
    );
  });
  it('does not read old event ledger history but retains the latest old processing error', async () => {
    const { sb, reads } = database({
      inference_results: [
        {
          ...result(),
          captured_at: '2026-10-11T03:55:00Z',
          created_at: '2026-10-11T03:55:00Z',
          status: 'failed',
          summary: { error: 'Model unavailable' },
        },
      ],
    });
    const data = await loadCameraLiveActivity(sb, org, ['cam-1'], policy, signal, now);
    expect(data?.cameras[0]).toMatchObject({ state: 'not_processing', events: [] });
    expect(reads.some((read) => read.table === 'inventory_changes')).toBe(false);
  });
  it('never reports model watching for paused, interrupted or disabled processing', async () => {
    for (const row of [
      { ...camera(), status: 'paused' },
      { ...camera(), last_capture_failure_at: now.toISOString() },
    ]) {
      const { sb } = database({ cameras: [row] });
      const data = await loadCameraLiveActivity(sb, org, ['cam-1'], policy, signal, now);
      expect(data?.cameras[0]?.state).not.toBe('watching');
      expect(data?.cameras[0]?.events).toEqual([]);
    }
    const { sb } = database();
    expect(
      (
        await loadCameraLiveActivity(
          sb,
          org,
          ['cam-1'],
          { ...policy, hostedInferenceEnabled: false },
          signal,
          now,
        )
      )?.cameras[0]?.state,
    ).toBe('not_processing');
  });
  it('keeps a camera watching while the workspace has no AI credit, as the hub does', async () => {
    // Each movement still waits in Review unnamed, so the camera is still watching.
    const { sb } = database();
    const data = await loadCameraLiveActivity(
      sb,
      org,
      ['cam-1'],
      { ...policy, aiCreditExhausted: true },
      signal,
      now,
    );
    expect(data?.cameras[0]?.state).toBe('watching');
  });
  it('says not processing when the Helper cannot read, even with credit used up', async () => {
    const { sb } = database({
      agent_health: [
        {
          agent_id: 'agent-1',
          organization_id: org,
          reported_at: at,
          recognition_ready: false,
          recognition_fault: 'Cloud recognition is unavailable.',
        },
      ],
    });
    const data = await loadCameraLiveActivity(
      sb,
      org,
      ['cam-1'],
      { ...policy, aiCreditExhausted: true },
      signal,
      now,
    );
    expect(data?.cameras[0]).toMatchObject({ state: 'not_processing', events: [] });
  });
  it('reads how the Helper stopped, so a clean stop is not processing at once, as the hub does', async () => {
    const { sb, reads } = database({
      agents: [
        {
          id: 'agent-1',
          organization_id: org,
          status: 'offline',
          agent_version: '0.3.10',
          last_heartbeat_at: at,
          last_stopped_at: '2026-10-11T03:59:58Z',
          last_stop_reason: 'app_quit',
        },
      ],
    });
    const data = await loadCameraLiveActivity(sb, org, ['cam-1'], policy, signal, now);
    expect(reads.find((read) => read.table === 'agents')?.columns).toBe(
      'id,status,agent_version,last_heartbeat_at,last_stopped_at,last_stop_reason',
    );
    expect(data?.cameras[0]).toMatchObject({ state: 'not_processing', events: [] });
  });
  it('says a camera is not processing while its Helper says it cannot read, as the hub does', async () => {
    const { sb, reads } = database({
      agent_health: [
        {
          agent_id: 'agent-1',
          organization_id: org,
          reported_at: at,
          recognition_ready: false,
          recognition_fault: 'Cloud recognition is unavailable.',
        },
      ],
    });
    const data = await loadCameraLiveActivity(sb, org, ['cam-1'], policy, signal, now);
    expect(data?.cameras[0]).toMatchObject({ state: 'not_processing', events: [] });
    const healthRead = reads.find((read) => read.table === 'agent_health');
    expect(healthRead?.filters).toContainEqual({ key: 'agent_id', value: ['agent-1'], kind: 'in' });
  });
  it('does not silently turn a failed or truncated ledger read into a no-events response', async () => {
    const failed = database({}, 'inventory_changes');
    await expect(
      loadCameraLiveActivity(failed.sb, org, ['cam-1'], policy, signal, now),
    ).rejects.toThrow('Read unavailable');
    const full = database({
      inventory_changes: Array.from({ length: 101 }, (_, i) => ({
        id: `change-${i}`,
        organization_id: org,
        inference_result_id: 'result-1',
        inventory_item_id: 'item-1',
        quantity_delta: 1,
        created_at: at,
        undo_of_change_id: null,
      })),
    });
    await expect(
      loadCameraLiveActivity(full.sb, org, ['cam-1'], policy, signal, now),
    ).rejects.toThrow('bound');
  });
});

it('reports an unconfirmed camera as not processing', async () => {
  const { sb, reads } = database({
    cameras: [{ ...camera(), frame_egress_consent_version: null }],
  });
  const data = await loadCameraLiveActivity(sb, org, ['cam-1'], policy, signal, now);
  expect(data?.cameras[0]).toMatchObject({ state: 'not_processing', events: [] });
  const columns = reads.find((read) => read.table === 'cameras')?.columns;
  for (const field of [
    'frame_egress_acknowledged_at',
    'frame_egress_acknowledged_by',
    'frame_egress_consent_version',
  ])
    expect(columns).toContain(field);
});
