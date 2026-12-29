import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { loadCreditStateStrict } from '@/lib/ai-credit/balance-load';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import {
  withTransientRetry,
  type PostgrestLikeError,
  type PostgrestLikeResult,
} from '@/lib/supabase/transient-retry';
import { orgsNeedingBillingCheck, type CameraHealthInput } from './camera-health-signals';

const HOUR_MS = 60 * 60_000;
const CRON_RETRY_DELAYS_MS = [250, 1_000, 2_500];

function readError(error: unknown): PostgrestLikeError {
  if (typeof error === 'object' && error !== null) {
    const value = error as { message?: unknown; code?: unknown };
    return {
      message: typeof value.message === 'string' ? value.message : 'unknown error',
      ...(typeof value.code === 'string' ? { code: value.code } : {}),
    };
  }
  return { message: 'unknown error' };
}

async function retryRead<T>(
  name: string,
  read: () => PromiseLike<PostgrestLikeResult<T>>,
): Promise<T> {
  const result = await withTransientRetry(
    async () => {
      try {
        return await read();
      } catch (error) {
        return { data: null, error: readError(error) };
      }
    },
    { delaysMs: CRON_RETRY_DELAYS_MS },
  );
  if (result.error)
    throw new Error(
      `camera-health: could not read ${name} — ${result.error.message ?? 'unknown error'}`,
    );
  return result.data;
}

function pages<T extends { id: string }>(
  name: string,
  read: (cursor: string | null) => PromiseLike<PostgrestLikeResult<T[]>>,
) {
  return readAllPages(`camera-health: ${name}`, async (cursor) => ({
    data: await retryRead(name, () => read(cursor)),
    error: null,
  }));
}

function counters(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0,
    ),
  );
}

/** Service-only operational counts; no room, product or person text is loaded. */
export async function loadCameraHealthInput(
  sb: SupabaseClient<Database>,
  now: Date,
  /**
   * Whether the facility approved this workspace's clips (the allowlist alone,
   * `clipEgressAuthorizedFor`). Never the deployment's configuration: an
   * outage there must page, not read as clip reading switched off.
   */
  clipEgressAuthorized: (organizationId: string) => boolean,
): Promise<CameraHealthInput> {
  const floor = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const firstHour = new Date(floor - 24 * HOUR_MS).toISOString();
  const endHour = new Date(floor).toISOString();
  const from = new Date(now.getTime() - 24 * HOUR_MS).toISOString();
  const heartbeatFrom = new Date(now.getTime() - 2 * HOUR_MS).toISOString();
  const yesterday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1),
  ).toISOString();
  const [orgRows, cameraRows, agentRows, events, agents, cameras, totals] = await Promise.all([
    pages('organizations', (cursor) => {
      let query = sb
        .from('organizations')
        .select('id')
        .is('deleted_at', null)
        .order('id')
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    pages('camera_health_hourly', (cursor) => {
      let query = sb
        .from('camera_health_hourly')
        .select('id, organization_id, camera_id, agent_id, hour, counters')
        .gte('hour', firstHour)
        .lt('hour', endHour)
        .order('id')
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    pages('agent_health_hourly', (cursor) => {
      let query = sb
        .from('agent_health_hourly')
        .select('id, organization_id, agent_id, hour, counters')
        .gte('hour', firstHour)
        .lt('hour', endHour)
        .order('id')
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    pages('agent_lifecycle_events', (cursor) => {
      let query = sb
        .from('agent_lifecycle_events')
        .select('id, organization_id, agent_id, kind, previous_exit, occurred_at')
        .gte('occurred_at', from)
        .lte('occurred_at', now.toISOString())
        .order('id')
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    pages('agents', (cursor) => {
      let query = sb
        .from('agents')
        .select('id, organization_id, last_heartbeat_at')
        .in('status', ['online', 'offline'])
        .not('token_hash', 'is', null)
        .gte('last_heartbeat_at', heartbeatFrom)
        .lte('last_heartbeat_at', now.toISOString())
        .order('id')
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    pages('cameras', (cursor) => {
      let query = sb
        .from('cameras')
        .select('id, organization_id, last_seen_at')
        .eq('status', 'active')
        .eq('connection_type', 'rtsp')
        .order('id')
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    }),
    // Approved WS12-D1 exception: all-org daily totals, never individual call rows.
    retryRead('gemini_vision_daily_totals', () =>
      sb.rpc('gemini_vision_daily_totals', {
        p_from: yesterday,
        p_to: now.toISOString(),
      }),
    ),
  ]);
  const organizationIds = new Set(orgRows.map((row) => row.id));
  const live = <T extends { organization_id: string | null }>(
    row: T,
  ): row is T & { organization_id: string } =>
    row.organization_id !== null && organizationIds.has(row.organization_id);
  const input: CameraHealthInput = {
    now,
    organizationIds,
    cameraHours: cameraRows.filter(live).map((row) => ({
      organizationId: row.organization_id,
      cameraId: row.camera_id,
      agentId: row.agent_id,
      hour: row.hour,
      counters: counters(row.counters),
    })),
    agentHours: agentRows.filter(live).map((row) => ({
      organizationId: row.organization_id,
      agentId: row.agent_id,
      hour: row.hour,
      counters: counters(row.counters),
    })),
    lifecycleEvents: events.filter(live).flatMap((row) =>
      row.kind === 'started' || row.kind === 'stopped'
        ? [
            {
              organizationId: row.organization_id,
              agentId: row.agent_id,
              kind: row.kind,
              previousExit: row.previous_exit,
              occurredAt: row.occurred_at,
            },
          ]
        : [],
    ),
    agents: agents.filter(live).map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      lastHeartbeatAt: row.last_heartbeat_at,
    })),
    cameras: cameras.filter(live).map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      lastSeenAt: row.last_seen_at,
    })),
    billing: { pausedOrgIds: new Set(), unknownOrgIds: new Set() },
    geminiDailyTotals: totals.map((row) => ({
      dayUtc: row.day_utc,
      reads: row.reads,
      unpricedReads: row.unpriced_reads,
      costMicros: row.cost_micros,
    })),
  };
  const pausedOrgIds = new Set<string>();
  const unknownOrgIds = new Set<string>();
  const flagged = [...new Set(orgsNeedingBillingCheck(input))].filter((orgId) =>
    organizationIds.has(orgId),
  );
  // A workspace the facility has not approved explains the signal; no billing read needed.
  const clipReadingOffOrgIds = new Set(flagged.filter((orgId) => !clipEgressAuthorized(orgId)));
  const candidates = flagged.filter((orgId) => !clipReadingOffOrgIds.has(orgId));
  // Bound the fan-out when an outage affects many workspaces at once.
  for (let offset = 0; offset < candidates.length; offset += 20) {
    await Promise.all(
      candidates.slice(offset, offset + 20).map(async (orgId) => {
        try {
          const [credit, access] = await Promise.all([
            retryRead('AI credit', async () => ({
              data: await loadCreditStateStrict(sb, orgId),
              error: null,
            })),
            retryRead('camera plan', async () => ({
              data: await loadCameraPlanAccess(sb, orgId),
              error: null,
            })),
          ]);
          if (credit.blocked || !access.allowed) pausedOrgIds.add(orgId);
        } catch {
          unknownOrgIds.add(orgId);
        }
      }),
    );
  }
  return { ...input, billing: { pausedOrgIds, unknownOrgIds }, clipReadingOffOrgIds };
}
