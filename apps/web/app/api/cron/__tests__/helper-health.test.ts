import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import type * as AgentRetirementModule from '@/lib/agent/agent-retirement-load';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  getClientIp: () => '127.0.0.1',
  rateLimiters: { webhook: {} },
}));
vi.mock('@/lib/observability/cron', () => ({
  withCronMonitor: (_slug: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@/lib/url/origin', () => ({ getRequestOrigin: () => 'https://app.test' }));
// Hoisted so assertions can reach the same mock the route calls.
const { logger } = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), alert: vi.fn() },
}));
vi.mock('@/lib/logger', () => ({ logger }));

const syncStandingNotifications = vi.fn();
vi.mock('@/lib/notifications/write', () => ({
  syncStandingNotifications: (...a: unknown[]) => syncStandingNotifications(...a),
}));

const retirement = vi.hoisted(() => vi.fn());
vi.mock('@/lib/agent/pairing-retirement-load', () => ({
  retireAbandonedPairingAttempts: retirement,
}));
const agentRetirement = vi.hoisted(() => ({ offline: vi.fn() }));
vi.mock('@/lib/agent/agent-retirement-load', () => ({
  markSilentAgentsOffline: agentRetirement.offline,
}));
const not = vi.fn();
const sendEmail = vi.fn();
const select = vi.fn();
const update = vi.fn();
vi.mock('@/lib/email/resend', () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));
vi.mock('@/lib/email/templates', () => ({
  cameraOfflineEmail: (input: Record<string, unknown>) => ({ subject: 'offline', html: '', input }),
}));

/** Table fixtures the fake Supabase client serves. */
const tables: Record<string, { data: unknown[]; error: null | { message: string } }> = {
  agents: { data: [], error: null },
  cameras: { data: [], error: null },
  notifications: { data: [], error: null },
  organizations: { data: [], error: null },
  users: { data: [], error: null },
  email_suppressions: { data: [], error: null },
};

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({
    from(table: string) {
      const fixture = tables[table] ?? { data: [], error: null };
      const result = {
        ...fixture,
        data:
          table === 'cameras'
            ? fixture.data.map((row) => ({
                frame_egress_acknowledged_at: '2026-10-01T00:00:00Z',
                frame_egress_acknowledged_by: 'owner',
                frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
                ...(row as Record<string, unknown>),
              }))
            : fixture.data,
      };
      const chain: Record<string, unknown> = {
        update: (values: Record<string, unknown>) => {
          update(table, values);
          return chain;
        },
        select: (fields: string) => {
          select(table, fields);
          return chain;
        },
        not: (...args: unknown[]) => {
          not(table, ...args);
          return chain;
        },
        eq: () => chain,
        in: () => chain,
        is: () => chain,
        lt: () => chain,
        maybeSingle: () => Promise.resolve({ data: result.data[0] ?? null, error: result.error }),
        then: (resolve: (v: unknown) => unknown) => resolve(result),
      };
      return chain;
    },
  }),
}));

import { POST } from '../helper-health/route';

const ORIG = process.env.CRON_SECRET;
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

function freshOwnedCamera() {
  // Helper-only outage tests need an active camera the silent Helper owns, even
  // while the camera has not yet crossed the separate one-hour staleness window.
  return {
    id: 'c1',
    organization_id: 'org-1',
    agent_ref: 'a1',
    rooms: { name: 'Supply' },
    status: 'active',
    connection_type: 'rtsp',
    last_seen_at: minutesAgo(2),
  };
}

function req(auth?: string) {
  return { headers: new Headers(auth ? { authorization: auth } : {}) } as never;
}
async function body(res: Response) {
  return (await res.json()) as { ok: boolean; data?: Record<string, unknown> };
}

beforeEach(() => {
  process.env.CRON_SECRET = 'secret';
  syncStandingNotifications.mockReset();
  sendEmail.mockReset();
  select.mockReset();
  update.mockReset();
  not.mockReset();
  retirement.mockReset().mockResolvedValue(0);
  agentRetirement.offline.mockReset().mockResolvedValue(0);
  sendEmail.mockResolvedValue({ ok: true });
  tables.agents = { data: [], error: null };
  tables.cameras = { data: [], error: null };
  tables.notifications = { data: [], error: null };
  tables.organizations = {
    data: [{ id: 'org-1', name: 'Harbor', notify_camera_offline: true, deleted_at: null }],
    error: null,
  };
  tables.users = {
    data: [{ id: 'u-1', email: 'admin@harbor.test', role: 'owner' }],
    error: null,
  };
  tables.email_suppressions = { data: [], error: null };
});
afterEach(() => {
  process.env.CRON_SECRET = ORIG;
});

describe('POST /api/cron/helper-health', () => {
  it('refuses an unauthenticated call', async () => {
    const res = await POST(req());
    expect(res.status).toBe(401);
    expect(retirement).not.toHaveBeenCalled();
  });

  it('reports all clear and clears the bell when everything is beating', async () => {
    tables.agents = {
      data: [
        { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(1) },
      ],
      error: null,
    };
    tables.cameras = {
      data: [
        {
          id: 'c1',
          organization_id: 'org-1',
          agent_ref: 'a1',
          rooms: { name: 'Supply' },
          status: 'active',
          connection_type: 'rtsp',
          last_seen_at: minutesAgo(2),
        },
      ],
      error: null,
    };
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ orgsDown: 0, emailed: 0 });
    // Zero is written, not skipped — a recovered org must lose its standing notice.
    expect(syncStandingNotifications).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      { camera_offline: 0 },
      { audienceUserIds: ['u-1'] },
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('clears a replaced ownerless Helper notice when its new owner and camera are fresh', async () => {
    tables.agents = {
      data: [
        {
          id: 'a-old',
          organization_id: 'org-1',
          status: 'online',
          last_heartbeat_at: minutesAgo(90),
        },
        {
          id: 'a-new',
          organization_id: 'org-1',
          status: 'online',
          last_heartbeat_at: minutesAgo(1),
        },
      ],
      error: null,
    };
    tables.cameras = {
      data: [{ ...freshOwnedCamera(), agent_ref: 'a-new' }],
      error: null,
    };
    tables.notifications = { data: [{ organization_id: 'org-1' }], error: null };

    const res = await POST(req('Bearer secret'));

    expect((await body(res)).data).toMatchObject({ orgsChecked: 1, orgsDown: 0, emailed: 0 });
    expect(select).toHaveBeenCalledWith('cameras', expect.stringContaining('agent_ref'));
    expect(syncStandingNotifications).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      { camera_offline: 0 },
      { audienceUserIds: ['u-1'] },
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'paused', status: 'paused', connection_type: 'rtsp' },
    { name: 'retired webcam', status: 'active', connection_type: 'webcam' },
    { name: 'retired phone', status: 'active', connection_type: 'phone' },
  ])('does not alert for a silent Helper owning only a $name camera', async (camera) => {
    tables.agents = {
      data: [
        { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(45) },
      ],
      error: null,
    };
    tables.cameras = {
      data: [{ ...freshOwnedCamera(), ...camera, last_seen_at: minutesAgo(90) }],
      error: null,
    };

    const res = await POST(req('Bearer secret'));

    expect((await body(res)).data).toMatchObject({ orgsDown: 0, emailed: 0 });
    expect(syncStandingNotifications).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      { camera_offline: 0 },
      { audienceUserIds: ['u-1'] },
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('still alerts for a stale active camera with no Helper row', async () => {
    tables.cameras = {
      data: [{ ...freshOwnedCamera(), agent_ref: null, last_seen_at: minutesAgo(90) }],
      error: null,
    };

    const res = await POST(req('Bearer secret'));

    expect((await body(res)).data).toMatchObject({ orgsDown: 1, emailed: 1 });
    expect(logger.warn).toHaveBeenCalledWith('helper-health: monitoring stopped', {
      orgId: 'org-1',
      helpersOffline: 0,
      camerasOffline: 1,
    });
    expect(sendEmail.mock.calls[0]?.[0]).toMatchObject({ input: { cameraLabel: 'Supply' } });
  });

  it('emails once when a site first goes dark', async () => {
    tables.agents = {
      data: [
        { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(45) },
      ],
      error: null,
    };
    tables.cameras = {
      data: [
        {
          id: 'c1',
          organization_id: 'org-1',
          agent_ref: 'a1',
          rooms: { name: 'Supply' },
          status: 'active',
          connection_type: 'rtsp',
          last_seen_at: minutesAgo(90),
        },
      ],
      error: null,
    };
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ orgsDown: 1, emailed: 1 });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'admin@harbor.test',
        input: expect.objectContaining({ cameraLabel: 'Supply' }),
      }),
    );
  });

  it('stays silent on later runs of the same outage', async () => {
    tables.agents = {
      data: [
        { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(45) },
      ],
      error: null,
    };
    tables.cameras = {
      data: [
        {
          id: 'c1',
          organization_id: 'org-1',
          agent_ref: 'a1',
          rooms: { name: 'Supply' },
          status: 'active',
          connection_type: 'rtsp',
          last_seen_at: minutesAgo(90),
        },
      ],
      error: null,
    };
    // The org already carries a standing camera_offline notice from an earlier run.
    tables.notifications = { data: [{ organization_id: 'org-1' }], error: null };
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ orgsDown: 1, emailed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
    // The bell is still refreshed, so the notice does not decay.
    expect(syncStandingNotifications).toHaveBeenCalled();
  });

  it('marks the ledger when the helper is down but no camera is stale yet', async () => {
    // The regression that shipped: the ledger was written from camerasOffline.length,
    // and syncStandingNotifications DELETES on 0. For the first hour of every outage
    // — helper silent at 15min, cameras not stale until 60min — the marker was wiped
    // and the same alert re-sent every 15 minutes.
    tables.agents = {
      data: [
        { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(45) },
      ],
      error: null,
    };
    tables.cameras = { data: [freshOwnedCamera()], error: null };

    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ orgsDown: 1, emailed: 1 });
    const [, , signals] = syncStandingNotifications.mock.calls[0] as [
      unknown,
      string,
      { camera_offline: number },
    ];
    // Non-zero, or the marker this org's dedup depends on deletes itself.
    expect(signals.camera_offline).toBeGreaterThan(0);
    expect(logger.warn).toHaveBeenCalledWith('helper-health: monitoring stopped', {
      orgId: 'org-1',
      helpersOffline: 1,
      camerasOffline: 0,
    });
    expect(sendEmail.mock.calls[0]?.[0]).toMatchObject({
      input: { cameraLabel: 'Camera runtime', lastSeen: 'not reporting' },
    });
  });

  it('never treats an abandoned pairing attempt as an outage', async () => {
    // An unpaired row has never had a heartbeat. Alerting on it told orgs every 15
    // minutes that something they never finished setting up had stopped.
    tables.agents = {
      data: [{ id: 'a1', organization_id: 'org-1', status: 'unpaired', last_heartbeat_at: null }],
      error: null,
    };
    tables.cameras = { data: [], error: null };
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ orgsDown: 0, emailed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('honours an org that switched camera alerts off', async () => {
    tables.cameras = { data: [freshOwnedCamera()], error: null };
    tables.agents = {
      data: [
        { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(45) },
      ],
      error: null,
    };
    tables.organizations = {
      data: [{ id: 'org-1', name: 'Harbor', notify_camera_offline: false, deleted_at: null }],
      error: null,
    };
    const res = await POST(req('Bearer secret'));
    expect((await body(res)).data).toMatchObject({ orgsDown: 1, emailed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  // This route no longer filters suppression itself. It used to keep its own
  // copy of the rule — which lowercased without trimming, read the whole table,
  // and `continue`d past a blocked admin SILENTLY, so an org whose every admin
  // had hard-bounced produced sent=0, failed=0 and not one log line while its
  // site sat dark. `sendEmail` owns the check for every sender now, so the route
  // delegates and reports what comes back.
  it('delegates suppression to sendEmail and reports an unreachable admin loudly', async () => {
    tables.cameras = { data: [freshOwnedCamera()], error: null };
    tables.agents = {
      data: [
        { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(45) },
      ],
      error: null,
    };
    sendEmail.mockResolvedValue({
      ok: false,
      suppressed: true,
      error: 'all recipients are suppressed',
      delivered: 0,
    });

    const res = await POST(req('Bearer secret'));

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((await body(res)).data).toMatchObject({ emailed: 0 });
    // The point of the change: this case is now audible instead of silent.
    expect(logger.error).toHaveBeenCalledWith(
      'helper-health: offline alert failed to send',
      expect.objectContaining({ suppressed: true }),
    );
    // `alert`, not `error`: a site that has gone dark with nobody told is
    // page-worthy, and a Sentry Log would not reach anyone.
    expect(logger.alert).toHaveBeenCalledWith(
      'helper-health: no admin could be alerted for this outage',
      expect.objectContaining({ orgId: 'org-1' }),
    );
  });

  // --- PM-425: the branch that alerted forever -------------------------------
  // The outage ledger and the recipient list were resolved separately with the
  // same admin-only predicate. With no admins, syncStandingNotifications wrote
  // nothing, so the transition guard never armed and logger.alert fired every 15
  // minutes indefinitely (72 occurrences and climbing before this was fixed).
  // None of it was covered, which is why the suite stayed green.
  const downAgent = {
    id: 'a1',
    organization_id: 'org-1',
    status: 'online',
    last_heartbeat_at: minutesAgo(45),
  };

  it('falls back to any active member when the org has no owner or manager left', async () => {
    tables.agents = { data: [downAgent], error: null };
    tables.cameras = { data: [freshOwnedCamera()], error: null };
    tables.users = {
      data: [{ id: 'u-9', email: 'nurse@harbor.test', role: 'staff' }],
      error: null,
    };

    const res = await POST(req('Bearer secret'));

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0]?.[0]).toMatchObject({ to: 'nurse@harbor.test' });
    expect((await body(res)).data).toMatchObject({ emailed: 1, orgsUnreachable: 0 });
  });

  it('writes the outage ledger for the SAME people it emails, so the alert cannot repeat', async () => {
    tables.agents = { data: [downAgent], error: null };
    tables.cameras = { data: [freshOwnedCamera()], error: null };
    tables.users = {
      data: [{ id: 'u-9', email: 'nurse@harbor.test', role: 'staff' }],
      error: null,
    };

    await POST(req('Bearer secret'));

    // Without the explicit audience, syncStandingNotifications resolves admins
    // itself, finds none, and silently writes nothing — the PM-425 defect.
    expect(syncStandingNotifications).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      { camera_offline: 1 },
      { audienceUserIds: ['u-9'] },
    );
  });

  it('records a genuinely unreachable org without raising a repeating Sentry issue', async () => {
    tables.agents = { data: [downAgent], error: null };
    tables.cameras = { data: [freshOwnedCamera()], error: null };
    tables.users = { data: [], error: null };

    const res = await POST(req('Bearer secret'));

    expect(sendEmail).not.toHaveBeenCalled();
    expect((await body(res)).data).toMatchObject({ orgsDown: 1, orgsUnreachable: 1 });
    expect(logger.error).toHaveBeenCalledWith(
      'helper-health: outage with no address on file for anyone in the org',
      expect.objectContaining({ orgId: 'org-1' }),
    );
    // The whole point: `alert` creates a Sentry ISSUE every run. This condition
    // is true on every run until somebody adds a user, so it must not.
    expect(logger.alert).not.toHaveBeenCalledWith(
      expect.stringContaining('no address on file'),
      expect.anything(),
    );
  });

  it('skips a soft-deleted org entirely, cameras and all', async () => {
    tables.agents = { data: [downAgent], error: null };
    tables.cameras = { data: [freshOwnedCamera()], error: null };
    tables.organizations = {
      data: [
        {
          id: 'org-1',
          name: 'Harbor',
          notify_camera_offline: true,
          deleted_at: '2026-08-01T00:00:00Z',
        },
      ],
      error: null,
    };

    const res = await POST(req('Bearer secret'));

    expect((await body(res)).data).toMatchObject({ orgsChecked: 0, orgsDown: 0, emailed: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(syncStandingNotifications).not.toHaveBeenCalled();
  });
});

it('does not alert for a stale camera that needs clip consent, even with a silent Helper', async () => {
  tables.agents = {
    data: [
      { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(90) },
    ],
    error: null,
  };
  tables.cameras = {
    data: [
      { ...freshOwnedCamera(), last_seen_at: minutesAgo(90), frame_egress_consent_version: null },
    ],
    error: null,
  };
  const res = await POST(req('Bearer secret'));
  expect((await body(res)).data).toMatchObject({ orgsDown: 0, emailed: 0 });
  expect(syncStandingNotifications).toHaveBeenCalledWith(
    expect.anything(),
    'org-1',
    { camera_offline: 0 },
    { audienceUserIds: ['u-1'] },
  );
  expect(sendEmail).not.toHaveBeenCalled();
  for (const field of [
    'frame_egress_acknowledged_at',
    'frame_egress_acknowledged_by',
    'frame_egress_consent_version',
  ])
    expect(select).toHaveBeenCalledWith('cameras', expect.stringContaining(field));
});

it.each([
  ['just had its clip OK recorded', { frame_egress_acknowledged_at: minutesAgo(20) }],
  ['was just resumed', { device_info: { monitoring_resumed_at: minutesAgo(20) } }],
])('gives a long-held camera that %s the whole window before alerting', async (_why, start) => {
  tables.cameras = {
    data: [{ ...freshOwnedCamera(), last_seen_at: minutesAgo(3 * 24 * 60), ...start }],
    error: null,
  };
  const res = await POST(req('Bearer secret'));
  expect((await body(res)).data).toMatchObject({ orgsDown: 0, emailed: 0 });
  expect(sendEmail).not.toHaveBeenCalled();
  expect(select).toHaveBeenCalledWith('cameras', expect.stringContaining('device_info'));
});

it('retires abandoned attempts once before reading only organization-owned agents', async () => {
  retirement.mockResolvedValue(326);
  const response = await POST(req('Bearer secret'));
  expect((await body(response)).data).toMatchObject({ pairingAttemptsRetired: 326 });
  expect(retirement).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.any(Date));
  expect(retirement.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[0]!);
  expect(not).toHaveBeenCalledWith('agents', 'organization_id', 'is', null);
});

it('warns if retirement fails but still alerts for an offline site', async () => {
  const error = new Error('retire abandoned pairings: unavailable');
  retirement.mockRejectedValue(error);
  tables.agents = {
    data: [
      { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(45) },
    ],
    error: null,
  };
  tables.cameras = { data: [freshOwnedCamera()], error: null };
  const response = await POST(req('Bearer secret'));
  expect((await body(response)).data).toMatchObject({
    pairingAttemptsRetired: 0,
    orgsDown: 1,
    emailed: 1,
  });
  expect(logger.warn).toHaveBeenCalledWith(
    'helper-health: could not retire abandoned pairing attempts',
    { error },
  );
  expect(sendEmail).toHaveBeenCalledOnce();
});

it('marks silent runtimes offline before reading agents', async () => {
  agentRetirement.offline.mockResolvedValue(6);
  const response = await POST(req('Bearer secret'));
  expect((await body(response)).data).toMatchObject({ agentsMarkedOffline: 6 });
  expect(agentRetirement.offline).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.any(Date),
  );
  expect(agentRetirement.offline.mock.invocationCallOrder[0]).toBeLessThan(
    select.mock.invocationCallOrder[0]!,
  );
});

it('never clears linked-runtime credentials, even after a month without cameras', async () => {
  const real = await vi.importActual<typeof AgentRetirementModule>(
    '@/lib/agent/agent-retirement-load',
  );
  agentRetirement.offline.mockImplementation(real.markSilentAgentsOffline);
  tables.agents = {
    data: [
      {
        id: 'a1',
        organization_id: 'org-1',
        status: 'online',
        last_heartbeat_at: minutesAgo(31 * 24 * 60),
        token_hash: 'linked-token',
      },
    ],
    error: null,
  };
  tables.cameras = { data: [], error: null };

  const response = await POST(req('Bearer secret'));

  expect(response.status).toBe(200);
  expect(update.mock.calls).toEqual([['agents', { status: 'offline' }]]);
});

it('still alerts for an offline site when the runtime housekeeping fails', async () => {
  const offlineError = new Error('mark silent agents offline: unavailable');
  agentRetirement.offline.mockRejectedValue(offlineError);
  tables.agents = {
    data: [
      { id: 'a1', organization_id: 'org-1', status: 'online', last_heartbeat_at: minutesAgo(45) },
    ],
    error: null,
  };
  tables.cameras = { data: [freshOwnedCamera()], error: null };
  const response = await POST(req('Bearer secret'));
  expect((await body(response)).data).toMatchObject({
    agentsMarkedOffline: 0,
    orgsDown: 1,
    emailed: 1,
  });
  expect(logger.warn).toHaveBeenCalledWith(
    'helper-health: could not mark silent camera runtimes offline',
    { error: offlineError },
  );
});
