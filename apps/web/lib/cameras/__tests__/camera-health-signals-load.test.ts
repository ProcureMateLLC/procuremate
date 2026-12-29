import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCameraHealthInput } from '../camera-health-signals-load';
import { KEYSET_PAGE_SIZE } from '@/lib/supabase/read-all-pages';
import type * as CameraHealthSignals from '../camera-health-signals';
const mocks = vi.hoisted(() => ({ candidates: vi.fn(), credit: vi.fn(), access: vi.fn() }));
vi.mock('../camera-health-signals', () => ({ orgsNeedingBillingCheck: mocks.candidates }));
vi.mock('@/lib/ai-credit/balance-load', () => ({ loadCreditStateStrict: mocks.credit }));
vi.mock('@/lib/billing/camera-access', () => ({ loadCameraPlanAccess: mocks.access }));

type Row = Record<string, unknown> & { id: string };
interface Filter {
  op: string;
  column: string;
  value: unknown;
}
interface Query {
  table: string;
  columns: string;
  filters: Filter[];
  order?: string;
  limit?: number;
}
const now = new Date('2026-10-20T00:07:00Z');
const hour = '2026-10-19T23:00:00Z';
const org = 'org-live';
const rowId = (n: number) => String(n).padStart(5, '0');
const hourly = (id: string, organization_id = org) => ({
  id,
  organization_id,
  camera_id: `camera-${id}`,
  agent_id: `agent-${id}`,
  hour,
  counters: { frames: 10 },
});
function baseRows(): Record<string, Row[]> {
  return {
    organizations: [{ id: org, deleted_at: null }],
    camera_health_hourly: [hourly('1')],
    agent_health_hourly: [hourly('1')],
    agent_lifecycle_events: [
      {
        id: '1',
        organization_id: org,
        agent_id: 'agent-1',
        kind: 'started',
        previous_exit: { kind: 'crash' },
        occurred_at: '2026-10-19T23:30:00Z',
      },
    ],
    agents: [
      {
        id: 'agent-1',
        organization_id: org,
        status: 'online',
        token_hash: 'paired',
        last_heartbeat_at: '2026-10-19T23:30:00Z',
      },
    ],
    cameras: [
      {
        id: 'camera-1',
        organization_id: org,
        status: 'active',
        connection_type: 'rtsp',
        last_seen_at: '2026-10-19T23:30:00Z',
      },
    ],
  };
}
function fakeSb(rows = baseRows()) {
  const queries: Query[] = [];
  const faults = new Map<string, ({ message: string; code?: string } | undefined)[]>();
  const thrown = new Map<string, Error[]>();
  const rpc = vi.fn().mockResolvedValue({
    data: [{ day_utc: '2026-10-20', reads: 5, unpriced_reads: 1, cost_micros: 12 }],
    error: null,
  });
  const from = vi.fn((table: string) => {
    const q: Query = { table, columns: '', filters: [] };
    const chain = {
      select(columns: string) {
        q.columns = columns;
        return chain;
      },
      order(column: string) {
        q.order = column;
        return chain;
      },
      limit(limit: number) {
        q.limit = limit;
        return chain;
      },
      eq(column: string, value: unknown) {
        q.filters.push({ op: 'eq', column, value });
        return chain;
      },
      is(column: string, value: unknown) {
        q.filters.push({ op: 'eq', column, value });
        return chain;
      },
      not(column: string, operator: string, value: unknown) {
        q.filters.push({ op: `not-${operator}`, column, value });
        return chain;
      },
      in(column: string, value: unknown[]) {
        q.filters.push({ op: 'in', column, value });
        return chain;
      },
      gte(column: string, value: unknown) {
        q.filters.push({ op: 'gte', column, value });
        return chain;
      },
      gt(column: string, value: unknown) {
        q.filters.push({ op: 'gt', column, value });
        return chain;
      },
      lt(column: string, value: unknown) {
        q.filters.push({ op: 'lt', column, value });
        return chain;
      },
      lte(column: string, value: unknown) {
        q.filters.push({ op: 'lte', column, value });
        return chain;
      },
      then(
        resolve: (result: {
          data: Row[] | null;
          error: { message: string; code?: string } | null;
        }) => unknown,
        reject?: (error: unknown) => unknown,
      ) {
        queries.push(q);
        const error = faults.get(table)?.shift();
        const failure = thrown.get(table)?.shift();
        if (failure) return Promise.reject(failure).then(resolve, reject);
        if (error) return Promise.resolve({ data: null, error }).then(resolve, reject);
        const data = (rows[table] ?? [])
          .filter((row) =>
            q.filters.every((f) => {
              const value = row[f.column];
              if (f.op === 'eq') return value === f.value;
              if (f.op === 'not-is') return value !== f.value;
              if (f.op === 'in') return (f.value as unknown[]).includes(value);
              if (typeof value !== 'string' || typeof f.value !== 'string') return false;
              const left = f.column === 'id' ? value : Date.parse(value);
              const right = f.column === 'id' ? f.value : Date.parse(f.value);
              if (f.op === 'gt') return left > right;
              if (f.op === 'gte') return left >= right;
              if (f.op === 'lt') return left < right;
              return left <= right;
            }),
          )
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, q.limit);
        return Promise.resolve({ data, error: null }).then(resolve, reject);
      },
    };
    return chain;
  });
  return {
    sb: { from, rpc } as unknown as Parameters<typeof loadCameraHealthInput>[0],
    queries,
    faults,
    thrown,
    rpc,
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.candidates.mockReturnValue([]);
  mocks.credit.mockResolvedValue({ blocked: false });
  mocks.access.mockResolvedValue({ allowed: true });
});

describe('loadCameraHealthInput', () => {
  it('reads all 1,200 rows of every table with ordered id cursors, including organizations', async () => {
    const rows = baseRows();
    for (const table of Object.keys(rows)) {
      const first = rows[table]?.[0];
      if (!first) throw new Error('fixture missing');
      rows[table] = Array.from({ length: 1200 }, (_, n) => ({
        ...first,
        id: table === 'organizations' && n === 0 ? org : rowId(n),
      }));
    }
    const c = fakeSb(rows);
    const result = await loadCameraHealthInput(c.sb, now, () => true);
    expect(result.cameraHours).toHaveLength(1200);
    expect(result.agentHours).toHaveLength(1200);
    expect(result.lifecycleEvents).toHaveLength(1200);
    expect(result.agents).toHaveLength(1200);
    expect(result.cameras).toHaveLength(1200);
    expect(result.organizationIds.size).toBe(1200);
    for (const table of Object.keys(rows)) {
      const pages = c.queries.filter((query) => query.table === table);
      expect(pages).toHaveLength(3);
      expect(pages.every((query) => query.limit === KEYSET_PAGE_SIZE && query.order === 'id')).toBe(
        true,
      );
      expect(pages[0]?.filters.some((f) => f.op === 'gt')).toBe(false);
      expect(pages[1]?.filters).toContainEqual({
        op: 'gt',
        column: 'id',
        value: rowId(table === 'organizations' ? 500 : 499),
      });
      expect(pages[2]?.filters).toContainEqual({
        op: 'gt',
        column: 'id',
        value: rowId(table === 'organizations' ? 1000 : 999),
      });
    }
  });
  it('uses complete UTC hours, rolling lifecycle/heartbeat windows and bounded aggregate totals', async () => {
    const c = fakeSb();
    const result = await loadCameraHealthInput(c.sb, now, () => true);
    for (const table of ['camera_health_hourly', 'agent_health_hourly']) {
      expect(c.queries.find((q) => q.table === table)?.filters).toEqual(
        expect.arrayContaining([
          { op: 'gte', column: 'hour', value: '2026-10-19T00:00:00.000Z' },
          { op: 'lt', column: 'hour', value: '2026-10-20T00:00:00.000Z' },
        ]),
      );
    }
    expect(c.queries.find((q) => q.table === 'agent_lifecycle_events')?.filters).toContainEqual({
      op: 'gte',
      column: 'occurred_at',
      value: '2026-10-19T00:07:00.000Z',
    });
    expect(c.queries.find((q) => q.table === 'agents')?.filters).toEqual(
      expect.arrayContaining([
        { op: 'gte', column: 'last_heartbeat_at', value: '2026-10-19T22:07:00.000Z' },
        { op: 'in', column: 'status', value: ['online', 'offline'] },
        { op: 'not-is', column: 'token_hash', value: null },
      ]),
    );
    expect(c.queries.find((q) => q.table === 'cameras')?.filters).toEqual(
      expect.arrayContaining([
        { op: 'eq', column: 'status', value: 'active' },
        { op: 'eq', column: 'connection_type', value: 'rtsp' },
      ]),
    );
    expect(c.rpc).toHaveBeenCalledExactlyOnceWith('gemini_vision_daily_totals', {
      p_from: '2026-10-19T00:00:00.000Z',
      p_to: now.toISOString(),
    });
    expect(result.geminiDailyTotals).toEqual([
      { dayUtc: '2026-10-20', reads: 5, unpricedReads: 1, costMicros: 12 },
    ]);
    expect(c.queries.some((q) => q.table === 'ai_call_log')).toBe(false);
    expect(c.queries.find((q) => q.table === 'agents')?.columns).toBe(
      'id, organization_id, last_heartbeat_at',
    );
    expect(c.queries.find((q) => q.table === 'cameras')?.columns).toBe(
      'id, organization_id, last_seen_at',
    );
  });
  it('excludes deleted/missing orgs from every input and from billing candidates', async () => {
    const rows = baseRows();
    rows.organizations?.push({ id: 'deleted', deleted_at: hour });
    for (const table of Object.keys(rows).filter((name) => name !== 'organizations')) {
      const first = rows[table]?.[0];
      if (!first) throw new Error('fixture missing');
      rows[table]?.push(
        { ...first, id: 'deleted-row', organization_id: 'deleted' },
        { ...first, id: 'missing-row', organization_id: 'missing' },
      );
    }
    mocks.candidates.mockReturnValue(['deleted', 'missing']);
    const c = fakeSb(rows);
    const result = await loadCameraHealthInput(c.sb, now, () => true);
    expect([...result.organizationIds]).toEqual([org]);
    for (const collection of [
      result.cameraHours,
      result.agentHours,
      result.lifecycleEvents,
      result.agents,
      result.cameras,
    ]) {
      expect(collection).toHaveLength(1);
      expect(collection[0]?.organizationId).toBe(org);
    }
    expect(mocks.credit).not.toHaveBeenCalled();
    expect(mocks.access).not.toHaveBeenCalled();
  });
  it('retains the whole earliest complete hour while excluding old, current and future rows', async () => {
    const rows = baseRows();
    rows.camera_health_hourly = [
      { ...hourly('old'), hour: '2026-10-18T23:00:00Z' },
      { ...hourly('earliest'), hour: '2026-10-19T00:00:00Z' },
      { ...hourly('latest'), hour: '2026-10-19T23:00:00Z' },
      { ...hourly('current'), hour: '2026-10-20T00:00:00Z' },
      { ...hourly('future'), hour: '2026-10-20T01:00:00Z' },
    ];
    const event = rows.agent_lifecycle_events?.[0];
    if (!event) throw new Error('fixture missing');
    rows.agent_lifecycle_events = [
      { ...event, id: 'old', occurred_at: '2026-10-19T00:06:59Z' },
      { ...event, id: 'boundary', occurred_at: '2026-10-19T00:07:00Z' },
      { ...event, id: 'current', occurred_at: now.toISOString() },
      { ...event, id: 'future', occurred_at: '2026-10-20T00:07:01Z' },
    ];
    const input = await loadCameraHealthInput(fakeSb(rows).sb, now, () => true);
    expect(input.cameraHours.map((row) => row.cameraId)).toEqual([
      'camera-earliest',
      'camera-latest',
    ]);
    expect(input.lifecycleEvents.map((row) => row.occurredAt)).toEqual([
      '2026-10-19T00:07:00Z',
      now.toISOString(),
    ]);
  });
  it('excludes unpaired/stale agents and paused/browser cameras', async () => {
    const rows = baseRows();
    rows.agents?.push(
      { ...rows.agents[0], id: 'unpaired', token_hash: null },
      { ...rows.agents[0], id: 'expired', status: 'expired' },
      { ...rows.agents[0], id: 'stale', last_heartbeat_at: '2026-10-19T22:06:59Z' },
    );
    rows.cameras?.push(
      { ...rows.cameras[0], id: 'paused', status: 'paused' },
      { ...rows.cameras[0], id: 'browser', connection_type: 'webcam' },
    );
    const result = await loadCameraHealthInput(fakeSb(rows).sb, now, () => true);
    expect(result.agents.map((row) => row.id)).toEqual(['agent-1']);
    expect(result.cameras.map((row) => row.id)).toEqual(['camera-1']);
  });
  it('keeps only numeric finite nonnegative counter values', async () => {
    const rows = baseRows();
    rows.camera_health_hourly = [
      {
        ...hourly('1'),
        counters: { frames: 20, text: '9', bad: -1, infinite: Infinity, nested: {}, empty: null },
      },
    ];
    expect(
      (await loadCameraHealthInput(fakeSb(rows).sb, now, () => true)).cameraHours[0]?.counters,
    ).toEqual({
      frames: 20,
    });
  });
  it('feeds actual sustained-not-ready candidates into billing without requiring any healthy org lookup', async () => {
    const real = await vi.importActual<typeof CameraHealthSignals>('../camera-health-signals');
    mocks.candidates.mockImplementation(real.orgsNeedingBillingCheck);
    const rows = baseRows();
    rows.agents?.push({ ...rows.agents[0], id: 'without-org', organization_id: null });
    rows.camera_health_hourly = [22, 23].map((hourNumber) => ({
      ...hourly(String(hourNumber)),
      camera_id: 'camera-1',
      agent_id: 'agent-1',
      hour: `2026-10-19T${hourNumber}:00:00Z`,
      counters: { frames: 0, loss_frames_not_ready: 600 },
    }));
    mocks.credit.mockResolvedValue({ blocked: true });
    const c = fakeSb(rows);
    const input = await loadCameraHealthInput(c.sb, now, () => true);
    expect([...input.billing.pausedOrgIds]).toEqual([org]);
    expect(mocks.credit).toHaveBeenCalledExactlyOnceWith(c.sb, org);
    expect(input.agents.map((row) => row.id)).toEqual(['agent-1']);
    expect(real.assessCameraHealth(input)).toContainEqual(
      expect.objectContaining({ kind: 'recognition_paused_billing', severity: 'watch' }),
    );
  });
  it('marks a workspace whose clip reading is off instead of reading its billing', async () => {
    const real = await vi.importActual<typeof CameraHealthSignals>('../camera-health-signals');
    mocks.candidates.mockImplementation(real.orgsNeedingBillingCheck);
    const rows = baseRows();
    rows.camera_health_hourly = [22, 23].map((hourNumber) => ({
      ...hourly(String(hourNumber)),
      camera_id: 'camera-1',
      agent_id: 'agent-1',
      hour: `2026-10-19T${hourNumber}:00:00Z`,
      counters: { frames: 0, loss_frames_not_ready: 18_000 },
    }));
    const c = fakeSb(rows);
    const clipReadingOn = vi.fn(() => false);
    const input = await loadCameraHealthInput(c.sb, now, clipReadingOn);
    expect(clipReadingOn).toHaveBeenCalledWith(org);
    expect([...(input.clipReadingOffOrgIds ?? [])]).toEqual([org]);
    expect(mocks.credit).not.toHaveBeenCalled();
    const signals = real.assessCameraHealth(input);
    expect(signals).toContainEqual(
      expect.objectContaining({ kind: 'clip_reading_off', severity: 'watch' }),
    );
    expect(
      signals
        .filter((signal) => signal.kind.startsWith('recognition_'))
        .map((signal) => signal.kind),
    ).toEqual([]);
  });
  it.each([
    ['camera', 'paused'],
    ['legacy agent', 'paused'],
    ['camera', 'unknown'],
    ['legacy agent', 'unknown'],
  ])('checks %s read-failure candidates and preserves %s billing', async (source, billing) => {
    const real = await vi.importActual<typeof CameraHealthSignals>('../camera-health-signals');
    mocks.candidates.mockImplementation(real.orgsNeedingBillingCheck);
    const rows = baseRows();
    if (source === 'camera')
      rows.camera_health_hourly = [{ ...hourly('1'), counters: { question_read_failed: 10 } }];
    else {
      rows.camera_health_hourly = [];
      rows.agent_health_hourly = [{ ...hourly('1'), counters: { question_read_failed: 10 } }];
    }
    if (billing === 'paused') mocks.credit.mockResolvedValue({ blocked: true });
    else mocks.credit.mockRejectedValue(new Error('credit lookup failed'));
    const c = fakeSb(rows);
    const input = await loadCameraHealthInput(c.sb, now, () => true);
    expect(mocks.credit).toHaveBeenCalledExactlyOnceWith(c.sb, org);
    expect(mocks.access).toHaveBeenCalledExactlyOnceWith(c.sb, org);
    const kind = billing === 'paused' ? 'reads_paused_billing' : 'reads_failing';
    expect(real.assessCameraHealth(input).find((signal) => signal.kind === kind)).toMatchObject({
      severity: billing === 'paused' ? 'watch' : 'stop',
      numbers: {
        failed: 10,
        ...(billing === 'unknown' ? { billing_state_unknown: 1 } : {}),
      },
    });
  });
  it('keeps actual read-failure billing lookups in batches of at most 20 organizations', async () => {
    const real = await vi.importActual<typeof CameraHealthSignals>('../camera-health-signals');
    mocks.candidates.mockImplementation(real.orgsNeedingBillingCheck);
    const rows = baseRows();
    const orgs = Array.from({ length: 21 }, (_, n) => `org-${rowId(n)}`);
    rows.organizations = orgs.map((id) => ({ id, deleted_at: null }));
    rows.camera_health_hourly = orgs.map((id) => ({
      ...hourly(id, id),
      counters: { question_read_failed: 10 },
    }));
    rows.cameras = orgs.map((id) => ({
      id: `camera-${id}`,
      organization_id: id,
      status: 'active',
      connection_type: 'rtsp',
      last_seen_at: hour,
    }));
    const release: (() => void)[] = [];
    mocks.credit.mockImplementation(
      () =>
        new Promise<{ blocked: boolean }>((resolve) => {
          release.push(() => resolve({ blocked: true }));
        }),
    );
    const loaded = loadCameraHealthInput(fakeSb(rows).sb, now, () => true);
    await vi.waitFor(() => expect(mocks.credit).toHaveBeenCalledTimes(20));
    expect(mocks.access).toHaveBeenCalledTimes(20);
    release.splice(0).forEach((finish) => finish());
    await vi.waitFor(() => expect(mocks.credit).toHaveBeenCalledTimes(21));
    release.splice(0).forEach((finish) => finish());
    expect([...(await loaded).billing.pausedOrgIds]).toEqual(orgs);
  });
  it.each([
    'organizations',
    'camera_health_hourly',
    'agent_health_hourly',
    'agent_lifecycle_events',
    'agents',
    'cameras',
  ])('names the failed %s read', async (table) => {
    const c = fakeSb();
    c.faults.set(table, [{ message: 'permission denied', code: '42501' }]);
    await expect(loadCameraHealthInput(c.sb, now, () => true)).rejects.toThrow(
      `camera-health: could not read ${table}`,
    );
  });
  it('names a later-page error and refuses a partial snapshot', async () => {
    const rows = baseRows();
    rows.camera_health_hourly = Array.from({ length: 1200 }, (_, n) => hourly(rowId(n)));
    const c = fakeSb(rows);
    c.faults.set('camera_health_hourly', [undefined, { message: 'page two failed' }]);
    await expect(loadCameraHealthInput(c.sb, now, () => true)).rejects.toThrow(
      'camera_health_hourly',
    );
  });
  it('rebuilds a table read after transient response or transport errors', async () => {
    const c = fakeSb();
    c.faults.set('camera_health_hourly', [{ code: 'PGRST205', message: 'reload' }]);
    c.thrown.set('agents', [new Error('connection reset')]);
    expect((await loadCameraHealthInput(c.sb, now, () => true)).cameraHours).toHaveLength(1);
    expect(c.queries.filter((q) => q.table === 'camera_health_hourly')).toHaveLength(2);
    expect(c.queries.filter((q) => q.table === 'agents')).toHaveLength(2);
  });
  it('names failed aggregate reads', async () => {
    const c = fakeSb();
    c.rpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } });
    await expect(loadCameraHealthInput(c.sb, now, () => true)).rejects.toThrow(
      'camera-health: could not read gemini_vision_daily_totals',
    );
  });
  it('retries aggregate and strict credit schema-cache failures without marking billing unknown', async () => {
    mocks.candidates.mockReturnValue([org]);
    mocks.credit.mockRejectedValueOnce(
      Object.assign(new Error('table reload'), { code: 'PGRST205' }),
    );
    const c = fakeSb();
    c.rpc.mockResolvedValueOnce({ data: null, error: { message: 'reload', code: 'PGRST205' } });
    const input = await loadCameraHealthInput(c.sb, now, () => true);
    expect(c.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.credit).toHaveBeenCalledTimes(2);
    expect(input.billing.unknownOrgIds.size).toBe(0);
  });
  it.each(['credit', 'plan'])(
    'marks billing paused when %s disallows recognition',
    async (source) => {
      mocks.candidates.mockReturnValue([org, org]);
      if (source === 'credit') mocks.credit.mockResolvedValue({ blocked: true });
      else mocks.access.mockResolvedValue({ allowed: false });
      const c = fakeSb();
      const input = await loadCameraHealthInput(c.sb, now, () => true);
      expect(mocks.credit).toHaveBeenCalledExactlyOnceWith(c.sb, org);
      expect(mocks.access).toHaveBeenCalledExactlyOnceWith(c.sb, org);
      expect([...input.billing.pausedOrgIds]).toEqual([org]);
      expect(input.billing.unknownOrgIds.size).toBe(0);
      expect(mocks.candidates).toHaveBeenCalledWith(
        expect.objectContaining({
          cameraHours: input.cameraHours,
          organizationIds: input.organizationIds,
        }),
      );
    },
  );
  it.each(['credit', 'plan'])(
    'marks billing unknown when %s lookup fails, even if its counterpart pauses',
    async (source) => {
      mocks.candidates.mockReturnValue([org]);
      if (source === 'credit') {
        mocks.credit.mockRejectedValue(new Error('credit unavailable'));
        mocks.access.mockResolvedValue({ allowed: false });
      } else {
        mocks.access.mockRejectedValue(new Error('plan unavailable'));
        mocks.credit.mockResolvedValue({ blocked: true });
      }
      const input = await loadCameraHealthInput(fakeSb().sb, now, () => true);
      expect([...input.billing.unknownOrgIds]).toEqual([org]);
      expect(input.billing.pausedOrgIds.size).toBe(0);
    },
  );
});
