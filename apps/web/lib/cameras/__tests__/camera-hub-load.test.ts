import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCameraHub } from '../camera-hub-load';
import { VISIBLE_CAMERA_EVENT_FILTER } from '../event-visibility';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { warn, error: vi.fn(), info: vi.fn() } }));

afterEach(() => {
  warn.mockReset();
});

interface Call {
  table: string;
  columns?: string;
  selectOptions?: unknown;
  filters: [string, unknown][];
  limit?: number;
  orders: [string, { ascending: boolean }][];
}

interface FakeOptions {
  consentVersion?: string | null;
  dismissed?: boolean;
  resumedAt?: unknown;
  lastCaptureFailureAt?: string | null;
  lastCaptureFailureReason?: string | null;
  /** Makes the camera an undismissed discovery last reported at this time. */
  reportedAt?: string;
  /** The workspace has spent all of its AI credit. */
  creditUsedUp?: boolean;
  /** The Helper's last heartbeat said why it is not reading. */
  recognitionFault?: string;
  /** The Helper's final report: when it stopped, and the raw reason it sent. */
  stopped?: { at: string; reason: string };
  /** `camera_placement_summary` rows, an error to fail it with, or 'throw' to reject. */
  placement?: Record<string, unknown>[] | { error: { code: string; message: string } } | 'throw';
  /** Fields replacing camera-1's own (its connection type, say). */
  cameraOverrides?: Record<string, unknown>;
  /** More camera rows after camera-1. */
  extraCameras?: Record<string, unknown>[];
}

/** A retired browser camera: only these ever wrote the legacy `camera_events` table. */
function browserCamera(id: string, connectionType: 'webcam' | 'phone') {
  return {
    id,
    room_id: null,
    created_at: '2026-06-01T00:00:00Z',
    status: 'active',
    connection_type: connectionType,
    frame_egress_acknowledged_at: null,
    frame_egress_acknowledged_by: null,
    frame_egress_consent_version: null,
    agent_ref: null,
    last_seen_at: null,
    last_capture_failure_at: null,
    last_capture_failure_reason: null,
    brand: null,
    model: null,
    device_info: {},
  };
}
const webcam = browserCamera('webcam-1', 'webcam');
const phone = browserCamera('phone-1', 'phone');

function fakeSupabase(options: FakeOptions = {}) {
  const calls: Call[] = [];
  const from = vi.fn((table: string) => {
    const call: Call = { table, filters: [], orders: [] };
    calls.push(call);
    const builder: Record<string, unknown> = {
      select: (_columns: string, options?: unknown) => {
        call.columns = _columns;
        call.selectOptions = options;
        return builder;
      },
      eq: (column: string, value: unknown) => {
        call.filters.push([column, value]);
        return builder;
      },
      in: (column: string, value: unknown) => {
        call.filters.push([column, value]);
        return builder;
      },
      gte: (column: string, value: unknown) => {
        call.filters.push([`gte:${column}`, value]);
        return builder;
      },
      not: (column: string, _operator: unknown, _value: unknown) => {
        call.filters.push(['not', column]);
        return builder;
      },
      or: (value: string) => {
        call.filters.push(['or', value]);
        return builder;
      },
      order: (column: string, options: { ascending: boolean }) => {
        call.orders.push([column, options]);
        return builder;
      },
      limit: (count: number) => {
        call.limit = count;
        return builder;
      },
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve(resultFor(call, options)).then(resolve),
    };
    return builder;
  });
  const rpcCalls: [string, unknown][] = [];
  const rpc = vi.fn((name: string, args: unknown) => {
    rpcCalls.push([name, args]);
    if (name === 'camera_placement_summary') {
      const placement = options.placement ?? [];
      if (placement === 'throw') return Promise.reject(new TypeError('fetch failed'));
      return Promise.resolve(
        Array.isArray(placement)
          ? { data: placement, error: null }
          : { data: null, error: placement.error },
      );
    }
    return Promise.resolve({
      data: [
        {
          included_micros: 10_000_000,
          included_used_micros: options.creditUsedUp ? 10_000_000 : 0,
          purchased_granted_micros: 0,
          purchased_spent_micros: 0,
        },
      ],
      error: null,
    });
  });
  return { sb: { from, rpc } as never, calls, rpcCalls };
}

function cameraDeviceInfo(options: FakeOptions) {
  if ('resumedAt' in options) return { monitoring_resumed_at: options.resumedAt };
  if (options.reportedAt) {
    return { agent_identity: 'mac:AA:BB', last_reported_at: options.reportedAt };
  }
  return options.dismissed
    ? {
        agent_identity: 'mac:AA:BB',
        setup_dismissed_at: '2026-08-19T12:00:00Z',
        last_reported_at: '2026-07-30T11:59:00Z',
      }
    : { agent_identity: 'mac:AA:BB' };
}

function resultFor(call: Call, options: FakeOptions) {
  if (call.table === 'agent_health') {
    return {
      data: options.recognitionFault
        ? [
            {
              agent_id: 'agent-1',
              reported_at: '2026-07-30T11:59:30.000Z',
              recognition_ready: false,
              recognition_fault: options.recognitionFault,
            },
          ]
        : [],
      error: null,
    };
  }
  if (call.table === 'agents') {
    return {
      data: [
        {
          id: 'agent-1',
          status: options.stopped ? 'offline' : 'paired',
          agent_version: '0.3.4',
          last_heartbeat_at: '2026-07-30T11:59:00.000Z',
          last_stopped_at: options.stopped?.at ?? null,
          last_stop_reason: options.stopped?.reason ?? null,
        },
      ],
      error: null,
    };
  }
  if (call.table === 'cameras') {
    return {
      data: [
        {
          id: 'camera-1',
          room_id: 'room-1',
          created_at: '2026-07-01T00:00:00Z',
          status: options.dismissed || options.reportedAt ? 'discovered' : 'active',
          connection_type: 'rtsp',
          frame_egress_acknowledged_at: '2026-07-01T00:00:00Z',
          frame_egress_acknowledged_by: 'owner',
          frame_egress_consent_version:
            'consentVersion' in options ? options.consentVersion : CAMERA_CLIP_CONSENT_VERSION,
          agent_ref: 'agent-1',
          last_seen_at: '2026-07-30T11:59:00.000Z',
          last_capture_failure_at: options.lastCaptureFailureAt ?? null,
          last_capture_failure_reason: options.lastCaptureFailureReason ?? null,
          brand: 'Reolink',
          model: 'E1 Pro',
          device_info: cameraDeviceInfo(options),
          ...options.cameraOverrides,
        },
        ...(options.extraCameras ?? []),
      ],
      error: null,
    };
  }
  if (call.table === 'rooms') {
    return {
      data: [{ id: 'room-1', name: 'Supply room' }],
      error: null,
    };
  }
  if (call.table === 'inference_results') {
    if (call.filters.some(([column, value]) => column === 'status' && value === 'needs_review')) {
      return {
        data: [
          {
            camera_id: 'camera-1',
            summary: { event_type: 'shelf_change' },
            pending_deltas: [{ quantity: -1, suggested_inventory_item_id: 'item-1' }],
          },
          {
            camera_id: 'camera-1',
            summary: {
              event_type: 'ambiguous_activity',
              display_text: 'shelf touched, count unchanged',
            },
            pending_deltas: [{ quantity: 0, inventory_delta_direction: 'none' }],
          },
          // Matched nothing in the room: explained on the row, never a decision.
          {
            camera_id: 'camera-1',
            summary: { event_type: 'shelf_change', display_text: '1 bed added' },
            pending_deltas: [{ quantity: 1, class_name: 'bed' }],
          },
        ],
        error: null,
      };
    }
    // The all-time latest for this camera: hours old, well outside any recency
    // window, exactly the row a 15-minute cutoff used to hide.
    return {
      data: [
        {
          camera_id: 'camera-1',
          captured_at: '2026-07-30T08:15:00.000Z',
          status: 'applied',
          summary: {},
        },
      ],
      error: null,
    };
  }
  if (call.table === 'camera_events') {
    if (call.filters.some(([column, value]) => column === 'status' && value === 'needs_review')) {
      return {
        data: [
          {
            camera_id: 'webcam-1',
            detections: [{ inventory_item_id: 'item-1', quantity: 2, confidence: 0.9 }],
          },
          // A retired browser-capture snapshot with no detections: the review page
          // has no card to show for it, so no Review button may promise one.
          { camera_id: 'webcam-1', detections: null },
          { camera_id: 'webcam-1', detections: [] },
        ],
        error: null,
      };
    }
    return { data: [], error: null };
  }
  return { data: null, error: null };
}

describe('loadCameraHub', () => {
  it('counts the oldest waiting backlog while latest activity remains newest-first', async () => {
    const { sb, calls } = fakeSupabase({ extraCameras: [webcam] });
    await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    const pending = calls.find((call) => call.table === 'inference_results' && call.limit === 1000);
    expect(pending?.orders).toEqual([
      ['captured_at', { ascending: true }],
      ['id', { ascending: true }],
    ]);
    const latest = calls.filter((call) => call.limit === 1);
    expect(latest.map((call) => call.table).sort()).toEqual([
      'camera_events',
      'inference_results',
      'inference_results',
    ]);
    expect(latest.find((call) => call.table === 'inference_results')?.orders).toEqual([
      ['captured_at', { ascending: false }],
    ]);
    expect(latest.find((call) => call.table === 'camera_events')?.orders).toEqual([
      ['triggered_at', { ascending: false }],
    ]);
  });

  it.each(['2026-07-30T11:59:30Z', null, '', 'bad', 123])(
    'threads resume metadata into status and fails closed when malformed: %s',
    async (resumedAt) => {
      const { sb } = fakeSupabase({ resumedAt });
      const hub = await loadCameraHub(
        sb,
        'org-1',
        '0.1.2',
        { enabled: true, reason: null },
        new Date('2026-07-30T12:00:00Z'),
      );
      expect(hub.coverage.watching).toBe(0);
      expect(hub.cameras[0]?.pill.label).toBe('Waiting for video');
    },
  );
  it('reads the workspace AI credit so a watching camera says it can’t name products', async () => {
    const { sb, rpcCalls } = fakeSupabase({ creditUsedUp: true });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );

    // Still watching: each movement waits in Review unnamed (WS2-D3).
    expect(hub.coverage.watching).toBe(1);
    expect(hub.cameras[0]).toMatchObject({
      state: 'connected',
      pill: { label: 'Can’t name products · AI credit used up' },
      nextAction: { label: 'Add AI credit', href: '/settings/ai-usage' },
    });
    expect(rpcCalls.filter(([name]) => name === 'ai_credit_state')).toEqual([
      ['ai_credit_state', { p_org: 'org-1' }],
    ]);
  });

  it('reads the placement counters for the org’s network cameras over both windows', async () => {
    const { sb, rpcCalls } = fakeSupabase({
      placement: [
        {
          camera_id: 'camera-1',
          monitored_seconds: 90_000,
          windows_inside_palm: 0,
          windows_rejected: 0,
          reaches_sent: 0,
          scene_checks_moved: 0,
          scene_checks_steady: 4,
        },
      ],
    });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    expect(rpcCalls.find(([name]) => name === 'camera_placement_summary')).toEqual([
      'camera_placement_summary',
      {
        p_camera_ids: ['camera-1'],
        p_since: '2026-07-23T12:00:00.000Z',
        p_scene_since: '2026-07-30T10:00:00.000Z',
      },
    ]);
    expect(hub.cameras[0]).toMatchObject({ placement: 'no_hands' });
  });

  it('still loads the hub, with no warning, when the placement read fails', async () => {
    const { sb } = fakeSupabase({
      placement: { error: { code: 'PGRST202', message: 'function not found' } },
    });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    expect(hub.cameras[0]?.placement).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith('camera placement summary unavailable', {
      organization_id: 'org-1',
      code: 'PGRST202',
    });
  });

  it('still loads the hub, with one warning, when the placement read throws', async () => {
    const { sb } = fakeSupabase({ placement: 'throw' });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    expect(hub.cameras[0]?.placement).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith('camera placement summary unavailable', {
      organization_id: 'org-1',
      code: 'TypeError',
    });
  });

  it('skips the placement read when the org has no network camera that can watch', async () => {
    for (const options of [
      { cameraOverrides: { connection_type: 'webcam' } },
      { reportedAt: '2026-07-30T11:59:00Z' },
    ]) {
      const { sb, rpcCalls } = fakeSupabase(options);
      await loadCameraHub(
        sb,
        'org-1',
        '0.1.2',
        { enabled: true, reason: null },
        new Date('2026-07-30T12:00:00Z'),
      );
      expect(rpcCalls.map(([name]) => name)).not.toContain('camera_placement_summary');
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('asks only about cameras that can watch, so a large subnet keeps its warning', async () => {
    const row = (id: string, over: Record<string, unknown>) => ({
      id,
      room_id: 'room-1',
      created_at: '2026-07-02T00:00:00Z',
      status: 'active',
      connection_type: 'rtsp',
      agent_ref: 'agent-1',
      last_seen_at: null,
      last_capture_failure_at: null,
      last_capture_failure_reason: null,
      brand: null,
      model: null,
      device_info: { agent_identity: `mac:${id}`, last_reported_at: '2026-07-30T11:59:00Z' },
      ...over,
    });
    // More than the function's 200-id limit, none of which can be watching.
    const discovered = Array.from({ length: 250 }, (_, index) =>
      row(`discovered-${index}`, { status: 'discovered', room_id: null }),
    );
    const { sb, rpcCalls } = fakeSupabase({
      placement: [
        {
          camera_id: 'camera-1',
          monitored_seconds: 90_000,
          windows_inside_palm: 0,
          windows_rejected: 0,
          reaches_sent: 0,
          scene_checks_moved: 0,
          scene_checks_steady: 4,
        },
      ],
      extraCameras: [
        ...discovered,
        // Elsewhere, so camera-1 does not read as sharing its room.
        row('paused', { status: 'paused', room_id: 'room-2' }),
        row('no-runtime', { agent_ref: null, room_id: 'room-2' }),
        row('no-room', { room_id: null }),
      ],
    });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    const call = rpcCalls.find(([name]) => name === 'camera_placement_summary');
    expect((call?.[1] as { p_camera_ids: string[] }).p_camera_ids).toEqual(['camera-1']);
    expect(hub.cameras.find((camera) => camera.id === 'camera-1')).toMatchObject({
      placement: 'no_hands',
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads how the Helper stopped and shows a clean stop as offline at once', async () => {
    const { sb, calls } = fakeSupabase({
      stopped: { at: '2026-07-30T11:59:20.000Z', reason: 'app_quit' },
    });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );

    expect(calls.find((call) => call.table === 'agents')?.columns).toBe(
      'id, status, agent_version, last_heartbeat_at, last_stopped_at, last_stop_reason',
    );
    expect(hub.helper).toMatchObject({
      state: 'offline',
      lastStop: { reason: 'app_quit', at: '2026-07-30T11:59:20.000Z', ago: 'just now' },
    });
    expect(hub.cameras[0]).toMatchObject({ state: 'error', condition: 'runtime_stopped' });
  });

  it('reads a reason it does not know as unknown', async () => {
    const { sb } = fakeSupabase({
      stopped: { at: '2026-07-30T11:59:20.000Z', reason: 'meteor' },
    });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    expect(hub.helper.lastStop?.reason).toBe('unknown');
  });

  it('reads what each Helper said about reading, scoped to the org', async () => {
    const fault =
      'Cloud recognition is unavailable: the bundled palm detector could not be loaded.';
    const { sb, calls } = fakeSupabase({ recognitionFault: fault });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );

    expect(hub.coverage.watching).toBe(0);
    expect(hub.cameras[0]).toMatchObject({
      pill: { label: 'Video only · not reading' },
      lastError: fault,
    });
    const healthRead = calls.find((call) => call.table === 'agent_health');
    expect(healthRead?.filters).toContainEqual(['organization_id', 'org-1']);
  });

  it('keeps cameras watching while AI credit remains', async () => {
    const { sb } = fakeSupabase();
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );

    expect(hub.cameras[0]?.pill.label).not.toContain('AI credit');
  });

  it('loads org-scoped capture failure into the shared status model', async () => {
    const { sb, calls } = fakeSupabase({ lastCaptureFailureAt: '2026-07-30T11:59:00.000Z' });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );

    expect(hub.coverage.watching).toBe(0);
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      pill: { label: 'Video interrupted' },
    });
    const cameraRead = calls.find((call) => call.table === 'cameras');
    expect(cameraRead?.columns?.split(', ')).toContain('last_capture_failure_at');
    expect(cameraRead?.filters).toContainEqual(['organization_id', 'org-1']);
  });

  it('loads the allowlisted login diagnostic into the shared web and phone status model', async () => {
    const { sb, calls } = fakeSupabase({
      lastCaptureFailureAt: '2026-07-30T11:59:30.000Z',
      lastCaptureFailureReason: 'login_rejected',
    });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    expect(hub.coverage.watching).toBe(0);
    expect(hub.cameras[0]).toMatchObject({
      pill: { label: 'Login needed' },
      nextAction: { label: 'Open camera setup', href: '/camera/connect' },
    });
    const cameraRead = calls.find((call) => call.table === 'cameras');
    expect(cameraRead?.columns?.split(', ')).toContain('last_capture_failure_reason');
    expect(cameraRead?.filters).toContainEqual(['organization_id', 'org-1']);
  });

  it('reads each camera’s true latest event with org-scoped limit-1 reads, no time cutoff', async () => {
    const { sb, calls } = fakeSupabase({ extraCameras: [webcam] });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );

    // One actionable helper delta plus the one webcam event with a detection that
    // names an item — the two detection-less webcam snapshots are not counted.
    expect(hub.totalPendingReviews).toBe(2);
    // An event hours old still surfaces as the last event — it must never read
    // as "no events yet" — while the camera correctly counts as quiet-but-connected.
    expect(hub.cameras.find((camera) => camera.id === 'camera-1')).toMatchObject({
      room: { id: 'room-1', name: 'Supply room' },
      state: 'connected',
      latestInferenceAt: '2026-07-30T08:15:00.000Z',
      lastError: null,
      // Hardware identity flows through so multiple cameras stay tellable apart;
      // the network address deliberately does not.
      identity: 'Reolink E1 Pro',
      unrecognizedCount: 1,
    });
    expect(hub.cameras.find((camera) => camera.id === 'camera-1')?.pill).toMatchObject({
      label: 'Watching · last event 3h ago',
    });

    for (const call of calls) {
      expect(call.filters).toContainEqual(['organization_id', 'org-1']);
      // No captured_at cutoff on the latest reads: the latest event is
      // all-time. (Pending webcam counts ARE retention-boxed — see below.)
      expect(call.filters.some(([column]) => column === 'gte:captured_at')).toBe(false);
    }

    // Per source: one latest read per camera (limit 1) plus one batched pending read.
    // The legacy webcam table is read only for the browser camera that could write it.
    const inferenceCalls = calls.filter((entry) => entry.table === 'inference_results');
    const webcamCalls = calls.filter((entry) => entry.table === 'camera_events');
    expect(inferenceCalls).toHaveLength(3);
    expect(webcamCalls).toHaveLength(2);

    const latestInference = inferenceCalls.find(
      (entry) => entry.limit === 1 && entry.filters.some(([, value]) => value === 'camera-1'),
    );
    const pendingInference = inferenceCalls.find((entry) => entry.limit === 1000);
    expect(latestInference?.filters).toContainEqual(['camera_id', 'camera-1']);
    expect(pendingInference?.filters).toContainEqual(['camera_id', ['camera-1', 'webcam-1']]);
    // Reviewable means photo-backed OR a text-contract question (PM-449),
    // inside the retention window — the badge must count exactly what the
    // queue will show.
    expect(pendingInference?.filters).toContainEqual([
      'or',
      expect.stringMatching(
        /^summary->>contract.in.\(text-v1,semantic-v1\),and\(thumbnail_path.not.is.null,created_at.gte./,
      ),
    ]);
    expect(pendingInference?.filters.some(([column]) => column === 'gte:created_at')).toBe(false);

    const latestWebcam = webcamCalls.find((entry) => entry.limit === 1);
    const pendingWebcam = webcamCalls.find((entry) => entry.limit === undefined);
    expect(latestWebcam?.filters).toContainEqual(['camera_id', 'webcam-1']);
    expect(latestWebcam?.filters).toContainEqual(['or', VISIBLE_CAMERA_EVENT_FILTER]);
    expect(pendingWebcam?.filters).toContainEqual(['camera_id', ['webcam-1']]);
    expect(pendingWebcam?.filters).toContainEqual(['not', 'snapshot_url']);
    expect(pendingWebcam?.filters.some(([column]) => column === 'gte:created_at')).toBe(true);
  });

  it('reads nothing from the legacy webcam table for a workspace of network cameras', async () => {
    const { sb, calls } = fakeSupabase();
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    expect(calls.filter((call) => call.table === 'camera_events')).toEqual([]);
    expect(hub.cameras[0]).toMatchObject({ id: 'camera-1', state: 'connected' });
    // The network camera's own review backlog is still read and counted.
    expect(hub.totalPendingReviews).toBe(1);
  });

  it('reads the legacy webcam table only for webcam and phone cameras', async () => {
    const { sb, calls } = fakeSupabase({ extraCameras: [webcam, phone] });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    const events = calls.filter((call) => call.table === 'camera_events');
    expect(
      events
        .filter((call) => call.limit === 1)
        .map((call) => call.filters.find(([column]) => column === 'camera_id')?.[1]),
    ).toEqual(['webcam-1', 'phone-1']);
    expect(events.filter((call) => call.limit === undefined)).toHaveLength(1);
    expect(events.find((call) => call.limit === undefined)?.filters).toContainEqual([
      'camera_id',
      ['webcam-1', 'phone-1'],
    ]);
    // A retired camera's queued snapshot still counts, on its own row.
    expect(hub.totalPendingReviews).toBe(2);
  });

  it('maps a persisted setup dismissal into the pure hub model', async () => {
    const { sb } = fakeSupabase({ dismissed: true });

    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );

    expect(hub.cameras).toHaveLength(0);
    expect(hub.dismissedCameras).toHaveLength(1);
    expect(hub.dismissedCameras?.[0]).toMatchObject({ id: 'camera-1' });
    expect(hub.coverage.attention).toBe(0);
  });

  it('maps the runtime report stamp so a discovery nobody reports any more is hidden', async () => {
    const now = new Date('2026-07-30T12:00:00Z');

    const fresh = await loadCameraHub(
      fakeSupabase({ reportedAt: '2026-07-30T11:59:00Z' }).sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      now,
    );
    expect(fresh.cameras).toEqual([
      expect.objectContaining({ id: 'camera-1', state: 'needs_setup' }),
    ]);

    const ghost = await loadCameraHub(
      fakeSupabase({ reportedAt: '2026-07-30T11:40:00Z' }).sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      now,
    );
    expect(ghost.cameras).toEqual([]);
    expect(ghost.dismissedCameras).toEqual([]);
  });
});

it.each([null, 'clips-old-1'])(
  'loads consent version %s as needing the owner OK',
  async (consentVersion) => {
    const { sb, calls } = fakeSupabase({ consentVersion });
    const hub = await loadCameraHub(
      sb,
      'org-1',
      '0.1.2',
      { enabled: true, reason: null },
      new Date('2026-07-30T12:00:00Z'),
    );
    expect(hub.cameras[0]).toMatchObject({
      state: 'error',
      clipConsentNeeded: true,
      nextAction: { kind: 'consent' },
    });
    const columns = calls.find((call) => call.table === 'cameras')?.columns;
    for (const field of [
      'frame_egress_acknowledged_at',
      'frame_egress_acknowledged_by',
      'frame_egress_consent_version',
    ])
      expect(columns).toContain(field);
  },
);
