import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const { authenticateAgentMock, checkRateLimitMock, fromMock } = vi.hoisted(() => ({
  authenticateAgentMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  fromMock: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: fromMock }),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { auth: {}, standard: {}, webhook: {} },
  checkRateLimit: checkRateLimitMock,
}));

vi.mock('@/lib/agent/auth', () => ({
  authenticateAgent: authenticateAgentMock,
}));

import { POST } from '../route';

interface DbError {
  code?: string;
  message: string;
}

interface DbResult {
  data: unknown;
  error: DbError | null;
}

function query(result: DbResult = { data: { id: 'updated' }, error: null }) {
  return {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    filter: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue(result),
    maybeSingle: vi.fn().mockResolvedValue(result),
    then: (
      resolve: (value: DbResult) => unknown,
      reject?: (reason: unknown) => unknown,
    ): Promise<unknown> => Promise.resolve(result).then(resolve, reject),
  };
}

const AGENT_ID = '11111111-1111-4111-a111-111111111111';
const OTHER_AGENT_ID = '22222222-2222-4222-a222-222222222222';
const ORG_ID = '33333333-3333-4333-a333-333333333333';
const OTHER_ORG_ID = '44444444-4444-4444-a444-444444444444';
/** Server time of every report in this file; stamped as device_info.last_reported_at. */
const REPORTED_AT = '2026-09-23T12:00:00.000Z';

function makeReq(cameras: Record<string, unknown>[] = []) {
  return new Request('http://test/api/agent/cameras/discovered', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-agent-token',
    },
    body: JSON.stringify({ cameras }),
  }) as unknown as NextRequest;
}

function queueQueries(...queries: ReturnType<typeof query>[]) {
  fromMock.mockImplementation(() => {
    const next = queries.shift();
    if (!next) throw new Error('unexpected cameras query');
    return next;
  });
}

function cameraRow(
  id: string,
  {
    identity,
    mac,
    ip,
    deviceInfo = {},
  }: {
    identity?: string;
    mac?: string | null;
    ip?: string | null;
    deviceInfo?: Record<string, unknown>;
  },
) {
  return {
    id,
    mac_address: mac ?? null,
    ip_address: ip ?? null,
    device_info: identity ? { ...deviceInfo, agent_identity: identity } : deviceInfo,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(REPORTED_AT));
  authenticateAgentMock.mockReset();
  checkRateLimitMock.mockReset();
  fromMock.mockReset();
  authenticateAgentMock.mockResolvedValue({ agentId: AGENT_ID, organizationId: ORG_ID });
  checkRateLimitMock.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('POST /api/agent/cameras/discovered', () => {
  it('persists the verified ONVIF EPR alongside a MAC identity for reconnect receipts', async () => {
    const load = query({ data: [], error: null });
    const insert = query();
    queueQueries(load, insert);
    const response = await POST(
      makeReq([
        {
          agent_identity: 'mac:AA:BB:CC:DD:EE:FF',
          mac_address: 'AA:BB:CC:DD:EE:FF',
          ip_address: '192.168.1.9',
          onvif_epr: 'URN:UUID:camera',
        },
      ]),
    );
    expect(response.status).toBe(200);
    const inserted: unknown = insert.insert.mock.calls[0]?.[0];
    expect(inserted).toMatchObject({ device_info: { onvif_epr: 'urn:uuid:camera' } });
  });
  it('returns 401 before touching the database when agent authentication fails', async () => {
    authenticateAgentMock.mockResolvedValue(null);

    const response = await POST(makeReq());

    expect(response.status).toBe(401);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('rejects an oversized discovery report before loading camera data', async () => {
    const response = await POST(makeReq([{ agent_identity: 'x'.repeat(530_000) }]));

    expect(response.status).toBe(413);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('loads the current organization and agent camera set once', async () => {
    const load = query({ data: [], error: null });
    queueQueries(load);

    const response = await POST(makeReq([]));

    expect(response.status).toBe(200);
    expect(fromMock).toHaveBeenCalledTimes(1);
    expect(load.select).toHaveBeenCalledWith('id, mac_address, ip_address, device_info');
    expect(load.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['agent_ref', AGENT_ID],
    ]);
  });

  it('refuses disagreeing stable identities instead of overwriting the first match', async () => {
    const identityRow = cameraRow('identity-row', {
      identity: 'onvif:urn:uuid:camera-1',
      mac: '02:00:00:00:00:01',
      ip: '10.0.0.1',
      deviceInfo: { manufacturer: 'Existing', custom_flag: true },
    });
    const macRow = cameraRow('mac-row', {
      identity: 'mac:02:00:00:00:00:02',
      mac: '02:00:00:00:00:02',
      ip: '10.0.0.2',
    });
    const ipRow = cameraRow('ip-row', {
      identity: 'mac:02:00:00:00:00:03',
      mac: '02:00:00:00:00:03',
      ip: '10.0.0.3',
    });
    const load = query({ data: [identityRow, macRow, ipRow], error: null });
    const update = query();
    queueQueries(load, update);

    const response = await POST(
      makeReq([
        {
          agent_identity: 'onvif:urn:uuid:camera-1',
          mac_address: '02-00-00-00-00-02',
          ip_address: '10.0.0.3',
          brand: 'Current',
        },
      ]),
    );

    expect(response.status).toBe(200);
    expect(update.update).not.toHaveBeenCalled();
    expect(fromMock).toHaveBeenCalledTimes(1);
    expect(await response.json()).toMatchObject({ data: { skipped: 1, upserted: 0 } });
  });

  it('matches a normalized real MAC before the current IP', async () => {
    const macRow = cameraRow('mac-row', {
      mac: '02:00:00:00:00:02',
      ip: '10.0.0.2',
    });
    const ipRow = cameraRow('ip-row', {
      mac: '02:00:00:00:00:03',
      ip: '10.0.0.3',
    });
    const load = query({ data: [macRow, ipRow], error: null });
    const update = query();
    queueQueries(load, update);

    await POST(
      makeReq([
        {
          agent_identity: 'onvif:urn:uuid:new',
          mac_address: '02-00-00-00-00-02',
          ip_address: '10.0.0.3',
        },
      ]),
    );

    expect(update.eq.mock.calls).toContainEqual(['id', 'mac-row']);
    const [payload] = update.update.mock.calls[0] as [Record<string, unknown>];
    expect(payload.device_info).toEqual({
      agent_identity: 'onvif:urn:uuid:new',
      last_reported_at: REPORTED_AT,
    });
  });

  it('refreshes an IP-only discovery without inventing a strong identity', async () => {
    const load = query({
      data: [
        cameraRow('ip-row', {
          ip: '10.0.0.8',
          deviceInfo: { manufacturer: 'Legacy', nested: { keep: true } },
        }),
      ],
      error: null,
    });
    const update = query();
    queueQueries(load, update);

    await POST(
      makeReq([
        {
          agent_identity: 'ip:10.0.0.8',
          mac_address: 'urn:uuid:not-a-real-mac',
          ip_address: '10.0.0.8',
        },
      ]),
    );

    expect(update.eq.mock.calls).toContainEqual(['id', 'ip-row']);
    const [payload] = update.update.mock.calls[0] as [Record<string, unknown>];
    expect(payload).not.toHaveProperty('mac_address');
    expect(payload.device_info).toEqual({
      manufacturer: 'Legacy',
      nested: { keep: true },
      agent_identity: 'ip:10.0.0.8',
      last_reported_at: REPORTED_AT,
    });
  });

  it('inserts when no index matches and stores only an honest MAC plus agent identity', async () => {
    const load = query({ data: [], error: null });
    const insert = query();
    queueQueries(load, insert);

    const response = await POST(
      makeReq([
        {
          agent_identity: 'onvif:urn:uuid:new-camera',
          mac_address: '02-00-00-00-00-09',
          ip_address: '10.0.0.9',
          brand: 'Axis',
        },
      ]),
    );

    const json = (await response.json()) as {
      ok: boolean;
      data: { upserted: number; skipped: number };
    };
    expect(json).toEqual({
      ok: true,
      data: { upserted: 1, skipped: 0, adopted: 0, conflicts: [] },
    });
    const [payload] = insert.insert.mock.calls[0] as [Record<string, unknown>];
    expect(payload.organization_id).toBe(ORG_ID);
    expect(payload.agent_ref).toBe(AGENT_ID);
    expect(payload.mac_address).toBe('02:00:00:00:00:09');
    expect(payload.device_info).toEqual({
      agent_identity: 'onvif:urn:uuid:new-camera',
      last_reported_at: REPORTED_AT,
    });
    expect(payload).not.toHaveProperty('rtsp_url');
    expect(payload).not.toHaveProperty('connection_credentials');
    expect(payload).not.toHaveProperty('last_seen_at');
  });

  it('accepts null optional fields emitted for a subnet-only camera', async () => {
    const load = query({ data: [], error: null });
    const insert = query();
    queueQueries(load, insert);

    const response = await POST(
      makeReq([
        {
          agent_identity: 'ip:192.168.4.78',
          mac_address: null,
          ip_address: '192.168.4.78',
          brand: null,
          model: null,
          onvif_service_url: null,
          source: 'camera',
          discovery_method: 'subnet',
        },
      ]),
    );

    expect(response.status).toBe(200);
    const [payload] = insert.insert.mock.calls[0] as [Record<string, unknown>];
    expect(payload).toMatchObject({
      organization_id: ORG_ID,
      agent_ref: AGENT_ID,
      ip_address: '192.168.4.78',
      mac_address: null,
      brand: null,
      model: null,
      onvif_service_url: null,
      discovery_method: 'subnet',
    });
  });

  it('preserves richer metadata when a subnet rediscovery reports unknown fields', async () => {
    const load = query({
      data: [
        {
          id: 'camera-rich',
          mac_address: '3C:78:95:EE:5F:0A',
          ip_address: '192.168.4.78',
          brand: 'TP-Link',
          model: 'Tapo C120',
          onvif_service_url: 'http://192.168.4.78/onvif/device_service',
          source: 'camera',
          device_info: { agent_identity: 'mac:3c:78:95:ee:5f:0a' },
        },
      ],
      error: null,
    });
    const update = query();
    queueQueries(load, update);

    await POST(
      makeReq([
        {
          agent_identity: 'mac:3c:78:95:ee:5f:0a',
          mac_address: '3c:78:95:ee:5f:0a',
          ip_address: '192.168.4.78',
          brand: null,
          model: null,
          onvif_service_url: null,
          source: null,
          discovery_method: 'subnet',
        },
      ]),
    );

    const [payload] = update.update.mock.calls[0] as [Record<string, unknown>];
    expect(payload).not.toHaveProperty('brand');
    expect(payload).not.toHaveProperty('model');
    expect(payload).not.toHaveProperty('onvif_service_url');
    expect(payload).not.toHaveProperty('source');
    expect(payload.mac_address).toBe('3C:78:95:EE:5F:0A');
    expect(payload).toMatchObject({
      ip_address: '192.168.4.78',
      agent_ref: AGENT_ID,
      device_info: { agent_identity: 'mac:3c:78:95:ee:5f:0a', last_reported_at: REPORTED_AT },
    });
    expect(payload).not.toHaveProperty('last_seen_at');
  });

  it('does not merge different stable cameras that temporarily share an IP', async () => {
    const load = query({
      data: [
        cameraRow('old-camera', {
          identity: 'mac:AA:BB:CC:DD:EE:01',
          mac: 'AA:BB:CC:DD:EE:01',
          ip: '192.168.4.78',
        }),
      ],
      error: null,
    });
    const insert = query({
      data: null,
      error: { code: '23505', message: 'cameras_org_ip_unique' },
    });
    // The conflicting row belongs to THIS agent (it was in the loaded set but
    // deliberately not merged), so no adoption happens and no conflict is
    // reported — it is simply skipped.
    const conflictLookup = query({
      data: { id: 'old-camera', mac_address: 'AA:BB:CC:DD:EE:01', agent_ref: AGENT_ID },
      error: null,
    });
    queueQueries(load, insert, conflictLookup);

    const response = await POST(
      makeReq([
        {
          agent_identity: 'mac:AA:BB:CC:DD:EE:02',
          mac_address: 'AA:BB:CC:DD:EE:02',
          ip_address: '192.168.4.78',
        },
      ]),
    );

    const json = (await response.json()) as {
      data: { upserted: number; skipped: number; adopted: number; conflicts: unknown[] };
    };
    expect(json.data).toEqual({ upserted: 0, skipped: 1, adopted: 0, conflicts: [] });
    expect(insert.update).not.toHaveBeenCalled();
    expect(fromMock).toHaveBeenCalledTimes(3);
  });

  it('scopes every matched update to the authenticated organization and agent', async () => {
    const load = query({
      data: [cameraRow('owned-row', { identity: 'onvif:urn:uuid:owned', ip: '10.0.0.10' })],
      error: null,
    });
    const update = query();
    queueQueries(load, update);

    await POST(makeReq([{ agent_identity: 'onvif:urn:uuid:owned', ip_address: '10.0.0.10' }]));

    expect(update.eq.mock.calls).toEqual([
      ['id', 'owned-row'],
      ['organization_id', ORG_ID],
      ['agent_ref', AGENT_ID],
      ['ip_address', '10.0.0.10'],
    ]);
    expect(update.filter).toHaveBeenCalledWith(
      'device_info',
      'eq',
      JSON.stringify({ agent_identity: 'onvif:urn:uuid:owned' }),
    );
    expect(update.eq.mock.calls).not.toContainEqual(['agent_ref', OTHER_AGENT_ID]);
    expect(update.eq.mock.calls).not.toContainEqual(['organization_id', OTHER_ORG_ID]);
  });

  it('does not clobber manual, other-agent, or other-org rows on unique-IP collisions', async () => {
    const load = query({ data: [], error: null });
    const insert = query({
      data: null,
      error: { code: '23505', message: 'cameras_org_ip_unique' },
    });
    // The conflict lookup is explicitly org-scoped, so a colliding row from
    // another org (which the unique index spans) is never found or adopted.
    const conflictLookup = query({ data: null, error: null });
    queueQueries(load, insert, conflictLookup);

    const response = await POST(
      makeReq([
        {
          agent_identity: 'onvif:urn:uuid:colliding-camera',
          ip_address: '10.0.0.50',
        },
      ]),
    );

    const json = (await response.json()) as {
      ok: boolean;
      data: { upserted: number; skipped: number; adopted: number; conflicts: unknown[] };
    };
    expect(json.data).toEqual({ upserted: 0, skipped: 1, adopted: 0, conflicts: [] });
    expect(conflictLookup.eq.mock.calls).toEqual([
      ['organization_id', ORG_ID],
      ['ip_address', '10.0.0.50'],
    ]);
    expect(conflictLookup.update).not.toHaveBeenCalled();
  });

  it('rebases discovery on a concurrent restore instead of re-adding its stale marker', async () => {
    const dismissedInfo = {
      agent_identity: 'mac:AA:BB:CC:DD:EE:FF',
      setup_dismissed_at: '2026-08-20T12:00:00.000Z',
    };
    const restoredInfo = { agent_identity: dismissedInfo.agent_identity };
    const load = query({
      data: [
        cameraRow('camera-race', {
          identity: 'mac:AA:BB:CC:DD:EE:FF',
          ip: '10.0.0.77',
          deviceInfo: { setup_dismissed_at: '2026-08-20T12:00:00.000Z' },
        }),
      ],
      error: null,
    });
    const conflictedUpdate = query({ data: null, error: null });
    const reload = query({
      data: cameraRow('camera-race', {
        identity: dismissedInfo.agent_identity,
        ip: '10.0.0.77',
      }),
      error: null,
    });
    const retry = query();
    queueQueries(load, conflictedUpdate, reload, retry);

    const response = await POST(
      makeReq([
        {
          agent_identity: dismissedInfo.agent_identity,
          ip_address: '10.0.0.77',
        },
      ]),
    );

    expect(response.status).toBe(200);
    expect(conflictedUpdate.filter).toHaveBeenCalledWith(
      'device_info',
      'eq',
      JSON.stringify({
        setup_dismissed_at: dismissedInfo.setup_dismissed_at,
        agent_identity: dismissedInfo.agent_identity,
      }),
    );
    expect(retry.filter).toHaveBeenCalledWith('device_info', 'eq', JSON.stringify(restoredInfo));
    const [retryPayload] = retry.update.mock.calls[0] as [Record<string, unknown>];
    expect(retryPayload.device_info).toEqual({ ...restoredInfo, last_reported_at: REPORTED_AT });
    expect(retryPayload.device_info).not.toHaveProperty('setup_dismissed_at');
  });

  it('stamps the report time on a matched row that has no device_info or identity yet', async () => {
    const load = query({
      data: [{ id: 'bare-row', mac_address: null, ip_address: '10.0.0.12', device_info: null }],
      error: null,
    });
    const update = query();
    queueQueries(load, update);

    const response = await POST(makeReq([{ ip_address: '10.0.0.12' }]));

    expect(response.status).toBe(200);
    expect(update.is).toHaveBeenCalledWith('device_info', null);
    const [payload] = update.update.mock.calls[0] as [Record<string, unknown>];
    expect(payload.device_info).toEqual({ last_reported_at: REPORTED_AT });
  });

  it('keeps a dismissal and refreshes the report time on every rescan', async () => {
    const dismissedInfo = {
      agent_identity: 'mac:02:00:00:00:00:31',
      setup_dismissed_at: '2026-09-20T10:00:00.000Z',
      last_reported_at: '2026-09-23T11:58:40.000Z',
    };
    const load = query({
      data: [
        {
          id: 'dismissed-row',
          mac_address: '02:00:00:00:00:31',
          ip_address: '10.0.0.31',
          device_info: dismissedInfo,
        },
      ],
      error: null,
    });
    const update = query();
    queueQueries(load, update);

    await POST(
      makeReq([
        {
          agent_identity: 'mac:02:00:00:00:00:31',
          mac_address: '02:00:00:00:00:31',
          ip_address: '10.0.0.31',
        },
      ]),
    );

    // The compare-and-set still guards on the row as it was loaded.
    expect(update.filter).toHaveBeenCalledWith('device_info', 'eq', JSON.stringify(dismissedInfo));
    const [payload] = update.update.mock.calls[0] as [Record<string, unknown>];
    expect(payload.device_info).toEqual({ ...dismissedInfo, last_reported_at: REPORTED_AT });
  });

  it.each([undefined, 'onvif:urn:uuid:previous-camera'])(
    'refuses to replace saved identity %s using only a reused IP',
    async (identity) => {
      const row = cameraRow('saved', { identity, ip: '10.0.0.7' });
      const load = query({ data: [row], error: null });
      const insert = query({ data: null, error: { code: '23505', message: 'address in use' } });
      const conflict = query({ data: { ...row, agent_ref: AGENT_ID }, error: null });
      queueQueries(load, insert, conflict);
      const response = await POST(
        makeReq([
          {
            agent_identity: 'mac:02:00:00:00:00:07',
            mac_address: '02:00:00:00:00:07',
            ip_address: '10.0.0.7',
          },
        ]),
      );
      expect(await response.json()).toMatchObject({ data: { upserted: 0, skipped: 1 } });
      for (const operation of [load, insert, conflict])
        expect(operation.update).not.toHaveBeenCalled();
    },
  );

  it('refuses a duplicate stable alias rather than choosing the first saved camera', async () => {
    const identity = 'onvif:urn:uuid:duplicated';
    const load = query({
      data: [
        cameraRow('one', { identity, ip: '10.0.0.1' }),
        cameraRow('two', { identity, ip: '10.0.0.2' }),
      ],
      error: null,
    });
    queueQueries(load);
    const response = await POST(makeReq([{ agent_identity: identity, ip_address: '10.0.0.3' }]));
    expect(await response.json()).toMatchObject({ data: { upserted: 0, skipped: 1 } });
    expect(fromMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a retry when the saved identity changed during its first guarded update', async () => {
    const identity = 'onvif:urn:uuid:original';
    const load = query({ data: [cameraRow('saved', { identity, ip: '10.0.0.1' })], error: null });
    const update = query({ data: null, error: null });
    const fresh = query({
      data: cameraRow('saved', {
        identity: 'onvif:urn:uuid:changed',
        ip: '10.0.0.1',
      }),
      error: null,
    });
    queueQueries(load, update, fresh);
    const response = await POST(makeReq([{ agent_identity: identity, ip_address: '10.0.0.3' }]));
    expect(await response.json()).toMatchObject({ data: { upserted: 0, skipped: 1 } });
    expect(fromMock).toHaveBeenCalledTimes(3);
  });

  it('adopts a camera whose owning helper was revoked, preserving everything but agent_ref', async () => {
    const load = query({ data: [], error: null });
    const insert = query({
      data: null,
      error: { code: '23505', message: 'cameras_org_ip_rtsp_unique' },
    });
    const conflictLookup = query({
      data: { id: 'orphaned-camera', mac_address: '02:00:00:00:00:07', agent_ref: OTHER_AGENT_ID },
      error: null,
    });
    const ownerLookup = query({
      data: { status: 'revoked', last_heartbeat_at: new Date().toISOString() },
      error: null,
    });
    const adopt = query({ data: { id: 'orphaned-camera' }, error: null });
    queueQueries(load, insert, conflictLookup, ownerLookup, adopt);

    const response = await POST(
      makeReq([
        {
          agent_identity: 'mac:02:00:00:00:00:07',
          mac_address: '02:00:00:00:00:07',
          ip_address: '10.0.0.70',
        },
      ]),
    );

    const json = (await response.json()) as {
      data: { upserted: number; skipped: number; adopted: number; conflicts: unknown[] };
    };
    expect(json.data).toEqual({ upserted: 0, skipped: 0, adopted: 1, conflicts: [] });
    // Re-link only: label/room/status/config are untouched.
    expect(adopt.update).toHaveBeenCalledWith({ agent_ref: AGENT_ID });
    // Compare-and-set on the previous owner, scoped to the org.
    expect(adopt.eq.mock.calls).toEqual([
      ['id', 'orphaned-camera'],
      ['organization_id', ORG_ID],
      ['agent_ref', OTHER_AGENT_ID],
      ['mac_address', '02:00:00:00:00:07'],
    ]);
    expect(adopt.is.mock.calls).toContainEqual(['device_info', null]);
  });

  it('does not transfer ownership on heartbeat expiry alone', async () => {
    const load = query({ data: [], error: null });
    const insert = query({
      data: null,
      error: { code: '23505', message: 'cameras_org_ip_rtsp_unique' },
    });
    const conflictLookup = query({
      data: { id: 'stale-camera', mac_address: null, agent_ref: OTHER_AGENT_ID },
      error: null,
    });
    const ownerLookup = query({
      data: {
        status: 'active',
        last_heartbeat_at: new Date(Date.now() - 11 * 60_000).toISOString(),
      },
      error: null,
    });
    const adopt = query({ data: { id: 'stale-camera' }, error: null });
    queueQueries(load, insert, conflictLookup, ownerLookup, adopt);

    const response = await POST(
      makeReq([{ agent_identity: 'ip:10.0.0.71', ip_address: '10.0.0.71' }]),
    );

    const json = (await response.json()) as {
      data: { upserted: number; skipped: number; adopted: number; conflicts: unknown[] };
    };
    expect(json.data).toEqual({ upserted: 0, skipped: 1, adopted: 0, conflicts: [] });
    expect(adopt.update).not.toHaveBeenCalled();
  });

  it('keeps skipping and reports a conflict when the owning helper is online', async () => {
    const load = query({ data: [], error: null });
    const insert = query({
      data: null,
      error: { code: '23505', message: 'cameras_org_ip_rtsp_unique' },
    });
    const conflictLookup = query({
      data: { id: 'busy-camera', mac_address: '02:00:00:00:00:08', agent_ref: OTHER_AGENT_ID },
      error: null,
    });
    const ownerLookup = query({
      data: { status: 'active', last_heartbeat_at: new Date().toISOString() },
      error: null,
    });
    queueQueries(load, insert, conflictLookup, ownerLookup);

    const response = await POST(
      makeReq([
        {
          agent_identity: 'mac:02:00:00:00:00:08',
          mac_address: '02:00:00:00:00:08',
          ip_address: '10.0.0.72',
        },
      ]),
    );

    const json = (await response.json()) as {
      data: { upserted: number; skipped: number; adopted: number; conflicts: unknown[] };
    };
    expect(json.data).toEqual({
      upserted: 0,
      skipped: 1,
      adopted: 0,
      conflicts: [
        {
          ip_address: '10.0.0.72',
          mac_address: '02:00:00:00:00:08',
          owned_by_online_helper: true,
        },
      ],
    });
  });

  it('returns 422 on invalid body and 429 when rate limited', async () => {
    const invalid = Array.from({ length: 201 }, (_, index) => ({
      ip_address: `192.168.1.${index}`,
    }));
    const invalidResponse = await POST(makeReq(invalid));
    expect(invalidResponse.status).toBe(422);

    checkRateLimitMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: false }), { status: 429 }),
    );
    const limitedResponse = await POST(makeReq([]));
    expect(limitedResponse.status).toBe(429);
  });
});
