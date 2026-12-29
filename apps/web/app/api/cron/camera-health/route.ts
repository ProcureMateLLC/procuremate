import type { NextRequest } from 'next/server';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { ok } from '@/lib/api/respond';
import { assessCameraHealth } from '@/lib/cameras/camera-health-signals';
import { loadCameraHealthInput } from '@/lib/cameras/camera-health-signals-load';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { logger } from '@/lib/logger';
import { withCronMonitor } from '@/lib/observability/cron';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';

const RETENTION_DAYS = 90;
const PRUNE_TABLES = [
  ['camera_health_hourly', 'hour'],
  ['agent_health_hourly', 'hour'],
  ['agent_lifecycle_events', 'occurred_at'],
  ['camera_clip_reads', 'occurred_at'],
] as const;

/** Aggregate diagnostics only; no product, room, customer or camera labels are read. */
export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-camera-health:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('camera-health', async () => {
    const sb = createServiceRoleClient();
    const now = new Date();
    // Only the facility allowlist makes not-ready frames expected: an unlisted
    // workspace's Helper is told not to read, so it gets a watch line. A
    // deployment-wide not_configured (a missing GEMINI_API_KEY or price) is an
    // outage, so every listed workspace keeps its stop alert.
    const input = await loadCameraHealthInput(sb, now, (organizationId) =>
      cameraAgentServerPolicy.clipEgressAuthorizedFor(organizationId),
    );
    const signals = assessCameraHealth(input);
    const countsByKind: Record<string, number> = {};
    for (const signal of signals) {
      countsByKind[signal.kind] = (countsByKind[signal.kind] ?? 0) + 1;
      const meta = {
        ...(signal.organizationId ? { organization_id: signal.organizationId } : {}),
        ...(signal.cameraId ? { camera_id: signal.cameraId } : {}),
        ...(signal.agentId ? { agent_id: signal.agentId } : {}),
        observed_at: now.toISOString(),
        window_hours: 24,
        ...signal.numbers,
      };
      const title = `camera health: ${signal.kind.replaceAll('_', ' ')}`;
      if (signal.severity === 'stop')
        logger.alert(signal.organizationId ? `${title} [${signal.organizationId}]` : title, meta, {
          fingerprint: signal.organizationId
            ? ['camera-health', signal.kind, signal.organizationId]
            : ['camera-health', signal.kind],
        });
      else logger.warn(title, meta);
    }

    const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86_400_000).toISOString();
    const pruned: Record<string, number | null> = {};
    const pruneFailedTables: string[] = [];
    for (const [table, column] of PRUNE_TABLES) {
      try {
        const { error, count } = await sb.from(table).delete({ count: 'exact' }).lt(column, cutoff);
        if (error) throw error;
        pruned[table] = count;
      } catch {
        // Continue independently: failure on one table must not silently extend all retention.
        pruned[table] = null;
        pruneFailedTables.push(table);
      }
    }
    if (pruneFailedTables.length > 0)
      logger.alert(
        'camera health: telemetry prune failed',
        { tables: pruneFailedTables, cutoff },
        { fingerprint: ['camera-health', 'telemetry_prune_failed'] },
      );
    return ok({
      signals: countsByKind,
      camerasAssessed: input.cameras.length,
      pruned,
      pruneFailedTables,
    });
  });
}

export { POST as GET };
