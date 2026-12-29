import { cameraDisplayName } from '@/lib/cameras/display-name';
import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { withTransientRetry, type PostgrestLikeError } from '@/lib/supabase/transient-retry';
import { ok } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { assessOfflineRisk, type OfflineAlertModel } from '@/lib/cameras/offline-alerts';
import { syncStandingNotifications } from '@/lib/notifications/write';
import { loadOrgAlertAudience, type OrgAlertAudience } from '@/lib/notifications/audience';
import { sendEmail } from '@/lib/email/resend';
import { cameraOfflineEmail } from '@/lib/email/templates';
import { getRequestOrigin } from '@/lib/url/origin';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import { monitoringResumedAt } from '@/lib/cameras/device-info';
import { retireAbandonedPairingAttempts } from '@/lib/agent/pairing-retirement-load';
import { markSilentAgentsOffline } from '@/lib/agent/agent-retirement-load';

/**
 * POST /api/cron/helper-health — every 15 minutes.
 *
 * Detects that a site has stopped being monitored. Before this existed, the ONLY
 * signal was the 14:00 UTC daily digest, so a helper machine switched off at 14:05
 * went unreported for nearly 24 hours while the /camera screen knew within 3 minutes.
 * Inventory silently stopped updating and nobody was told.
 *
 * The in-app bell is re-synced every run (idempotent — `syncStandingNotifications`
 * rewrites rather than stacking). Email is sent only on the TRANSITION into an
 * outage, using the org's existing standing notice as the ledger, so a site that is
 * down all weekend is emailed once, not every quarter hour.
 *
 * This route is the SOLE writer of the `camera_offline` standing kind. The daily
 * digest deliberately omits it (see `cron/notifications`): that route sees only
 * camera staleness, so for a helper-only outage it wrote a 0, which DELETES the rows
 * — erasing the ledger below and making the next sweep re-send as a fresh outage.
 *
 * It also keeps `agents` honest: a runtime silent 15 minutes is marked offline.
 *
 * Gated by CRON_SECRET. Schedule registered in vercel.json.
 */
/**
 * Nothing waits on a cron that runs every 15 minutes, so it can afford to sit out
 * a gateway blip that an interactive read cannot. Longer and one attempt deeper
 * than the interactive default of [150, 400].
 */
const CRON_RETRY_DELAYS_MS = [250, 1_000, 2_500];

/**
 * Name the read that failed. Rethrowing Supabase's bare message meant Sentry
 * grouped every failure by the upstream's wording, so an infrastructure reset and
 * a genuine permission error landed in the same bucket — and the issue title said
 * nothing about which query broke.
 */
function readFailure(what: string, error: PostgrestLikeError): Error {
  return new Error(`helper-health: could not read ${what} — ${error.message ?? 'unknown error'}`);
}

export async function POST(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-helper-health:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('helper-health', async () => {
    const sb = createServiceRoleClient();
    const appUrl = getRequestOrigin(req);
    const now = new Date();
    let pairingAttemptsRetired = 0;
    try {
      pairingAttemptsRetired = await retireAbandonedPairingAttempts(sb, now);
    } catch (error) {
      logger.warn('helper-health: could not retire abandoned pairing attempts', { error });
    }
    // A runtime silent 15 minutes reads offline. Contain housekeeping failures
    // so they never cost an org its outage alert.
    let agentsMarkedOffline = 0;
    try {
      agentsMarkedOffline = await markSilentAgentsOffline(sb, now);
    } catch (error) {
      logger.warn('helper-health: could not mark silent camera runtimes offline', { error });
    }

    // These three reads used to rethrow Supabase's raw message, so a transient
    // gateway reset — the request never reaching a database — killed the entire
    // run unhandled, and Sentry grouped the crash under the upstream's prose
    // ("upstream connect error … delayed connect error: 111") instead of ours
    // (PM-422). Retry the transport blips, and name the read that failed so a
    // genuine failure stays legible and groups on OUR operation.
    const [agentsResult, camerasResult, alreadyNoticedResult, orgsResult] = await Promise.all([
      // `status` matters: an `unpaired`/`expired` row is an abandoned pairing
      // attempt, not a site that stopped being watched.
      withTransientRetry(
        () =>
          sb
            .from('agents')
            .select('id, organization_id, status, last_heartbeat_at')
            .not('organization_id', 'is', null),
        { delaysMs: CRON_RETRY_DELAYS_MS },
      ),
      withTransientRetry(
        () =>
          sb
            .from('cameras')
            .select(
              'id, organization_id, agent_ref, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at)), status, connection_type, last_seen_at, device_info, frame_egress_acknowledged_at, frame_egress_acknowledged_by, frame_egress_consent_version',
            ),
        { delaysMs: CRON_RETRY_DELAYS_MS },
      ),
      // The ledger: which orgs were ALREADY known to be down before this run.
      withTransientRetry(
        () => sb.from('notifications').select('organization_id').eq('kind', 'camera_offline'),
        { delaysMs: CRON_RETRY_DELAYS_MS },
      ),
      // Org name, preference and soft-delete state for every org, in one read.
      // This used to be a per-org `maybeSingle()` inside notifyOrg — one extra
      // round trip for every site that was down — and it never looked at
      // `deleted_at`, so a deleted org's leftover `agents`/`cameras` rows kept
      // it in the sweep for the whole 90-day retention window, alerting about a
      // site nobody can act on. Every other cron in this folder filters it.
      withTransientRetry(
        () => sb.from('organizations').select('id, name, notify_camera_offline, deleted_at'),
        { delaysMs: CRON_RETRY_DELAYS_MS },
      ),
    ]);
    if (agentsResult.error) throw readFailure('agents', agentsResult.error);
    if (camerasResult.error) throw readFailure('cameras', camerasResult.error);
    if (alreadyNoticedResult.error) {
      throw readFailure('the camera_offline ledger', alreadyNoticedResult.error);
    }
    if (orgsResult.error) throw readFailure('organizations', orgsResult.error);
    const orgById = new Map(
      (
        (orgsResult.data ?? []) as {
          id: string;
          name: string | null;
          notify_camera_offline: boolean | null;
          deleted_at: string | null;
        }[]
      ).map((row) => [row.id, row]),
    );

    const agentsByOrg = groupBy(
      (agentsResult.data ?? []) as {
        id: string;
        organization_id: string;
        status: string;
        last_heartbeat_at: string | null;
      }[],
      (row) => row.organization_id,
    );
    const camerasByOrg = groupBy(
      (camerasResult.data ?? []) as {
        id: string;
        organization_id: string;
        agent_ref: string | null;
        rooms: Parameters<typeof cameraDisplayName>[0];
        status: string;
        connection_type: string;
        frame_egress_acknowledged_at: string | null;
        frame_egress_acknowledged_by: string | null;
        frame_egress_consent_version: string | null;
        last_seen_at: string | null;
        device_info: unknown;
      }[],
      (row) => row.organization_id,
    );
    const alreadyNoticed = new Set(
      ((alreadyNoticedResult.data ?? []) as { organization_id: string }[]).map(
        (row) => row.organization_id,
      ),
    );

    const orgIds = new Set(
      [...agentsByOrg.keys(), ...camerasByOrg.keys()].filter((id) => {
        // Unknown org id = a row whose org is gone entirely; nothing to alert.
        return orgById.get(id)?.deleted_at === null;
      }),
    );
    let orgsDown = 0;
    let emailed = 0;
    let bellSyncFailed = 0;
    let orgsUnreachable = 0;

    for (const orgId of orgIds) {
      const risk = assessOfflineRisk({
        now,
        agents: (agentsByOrg.get(orgId) ?? []).map((agent) => ({
          id: agent.id,
          status: agent.status,
          lastHeartbeatAt: agent.last_heartbeat_at,
        })),
        cameras: (camerasByOrg.get(orgId) ?? []).map((camera) => ({
          id: camera.id,
          agentRef: camera.agent_ref,
          label: cameraDisplayName(camera.rooms, camera.id),
          status: camera.status,
          connectionType: camera.connection_type,
          clipConsentCurrent: hasCurrentClipConsent(camera),
          lastSeenAt: camera.last_seen_at,
          // A just-confirmed or just-resumed camera gets the whole window to report.
          clipConsentAt: camera.frame_egress_acknowledged_at,
          monitoringResumedAt: monitoringResumedAt(camera.device_info) ?? null,
        })),
      });

      // The ledger must record THAT we alerted, not how many cameras were stale.
      // Keying it off `camerasOffline.length` meant a helper-only outage synced a
      // count of 0 — and `syncStandingNotifications` DELETES the org's rows on 0.
      // That erased the very marker the transition guard below reads, so every run
      // looked like the first one and re-sent the email every 15 minutes, forever,
      // for any org whose cameras had not yet crossed the 1-hour staleness line.
      const standing = risk.monitoringStopped ? Math.max(1, risk.camerasOffline.length) : 0;
      // Keep the bell truthful either way: a recovered org must have its notice
      // cleared, not just a newly-down org gain one.
      //
      // Contained per-org: unguarded, one org's bell write throwing killed the
      // whole sweep, and every org after it in iteration order silently lost its
      // alert for the run — including the emails.
      // ONE audience for both the bell row and the email. These used to be
      // resolved separately with the same admin-only predicate, which is what
      // made PM-425 unbounded: an org with no admins wrote no ledger row, so the
      // transition guard below never armed and the alert re-fired every cycle.
      let audience: OrgAlertAudience;
      try {
        audience = await loadOrgAlertAudience(sb, orgId);
      } catch (err) {
        // A failed read is NOT "nobody on file" — leave the ledger alone and try
        // again next cycle rather than clearing a standing notice on a blip.
        logger.error('helper-health: could not resolve who to alert; skipping this org', {
          orgId,
          error: err,
        });
        continue;
      }

      try {
        await syncStandingNotifications(
          sb,
          orgId,
          { camera_offline: standing },
          { audienceUserIds: audience.userIds },
        );
      } catch (err) {
        bellSyncFailed += 1;
        logger.error('helper-health: bell sync failed; continuing with the other orgs', {
          orgId,
          error: err,
        });
      }

      if (!risk.monitoringStopped) continue;
      orgsDown += 1;
      logger.warn('helper-health: monitoring stopped', {
        orgId,
        helpersOffline: risk.helpersOffline,
        camerasOffline: risk.camerasOffline.length,
      });

      if (audience.tier === 'none') {
        orgsUnreachable += 1;
        // Deliberately `error`, not `alert`. This condition is true on EVERY run
        // until somebody adds a user, so raising a Sentry issue each cycle just
        // buries the alerts that are actually actionable — logger.alert's own
        // contract says an alert that fires constantly is one nobody reads. It
        // stays a searchable error log, and `orgsUnreachable` in the cron result
        // is the number to monitor.
        logger.error('helper-health: outage with no address on file for anyone in the org', {
          orgId,
        });
        continue;
      }

      // Transition only. Already-noticed orgs stay silent until they recover.
      if (alreadyNoticed.has(orgId)) continue;
      // Present by construction: orgIds was filtered to orgs that exist above.
      const org = orgById.get(orgId);
      if (org) emailed += await notifyOrg(orgId, risk, appUrl, audience, org);
    }

    return ok({
      orgsChecked: orgIds.size,
      orgsDown,
      emailed,
      bellSyncFailed,
      orgsUnreachable,
      pairingAttemptsRetired,
      agentsMarkedOffline,
    });
  });
}

/** Email the org's admins once, respecting their preference and suppression list. */
async function notifyOrg(
  orgId: string,
  risk: OfflineAlertModel,
  appUrl: string,
  audience: OrgAlertAudience,
  org: { name: string | null; notify_camera_offline: boolean | null },
): Promise<number> {
  if ((org.notify_camera_offline ?? true) === false) return 0;

  // The audience was resolved once by the caller and is the SAME set the standing
  // bell row was written for, so "we emailed them" and "the ledger says we told
  // them" can never disagree. The empty case is handled there, before this runs.
  const recipients = audience.emails;
  if (recipients.length === 0) return 0;

  // Suppression is NOT checked here. `sendEmail` enforces it for every sender, so
  // a second copy of the rule in this file was a parallel system that had already
  // diverged: it lowercased without trimming, and it read the whole table rather
  // than filtering by address. Worse, it `continue`d past a suppressed admin
  // silently — so an org whose every admin had hard-bounced produced sent=0,
  // failed=0 and not one log line, while its site sat dark. Letting the send
  // report the suppression puts that case in the `else` below, where it is loud.

  // One email per site, naming the first affected camera — not one per camera. A
  // helper going down takes every camera with it, and ten identical emails is how an
  // alert gets filtered to trash. When the helper is the fault there may be no stale
  // camera at all, so say that rather than invent one called "Camera / last seen never".
  const lead = risk.camerasOffline[0];
  const helperIsTheFault = risk.helpersOffline > 0 && risk.camerasOffline.length === 0;
  let sent = 0;
  let failed = 0;
  for (const email of recipients) {
    const result = await sendEmail({
      to: email,
      unsubscribe: { orgId, category: 'camera_offline' },
      ...cameraOfflineEmail({
        organizationName: org.name ?? 'Your workspace',
        cameraLabel: helperIsTheFault ? 'Camera runtime' : (lead?.label ?? 'Camera'),
        lastSeen: helperIsTheFault ? 'not reporting' : (lead?.lastSeenAt ?? 'never'),
        appUrl,
      }),
    });
    if (result.ok) sent += 1;
    else {
      failed += 1;
      // Without this, a missing RESEND_API_KEY, a Resend outage, or an admin
      // whose address has hard-bounced is indistinguishable from "nobody needed
      // telling" — the alert simply never arrives and never errors.
      logger.error('helper-health: offline alert failed to send', {
        orgId,
        suppressed: result.suppressed === true,
        reason: result.error,
      });
    }
  }
  if (failed > 0 && sent === 0) {
    logger.alert('helper-health: no admin could be alerted for this outage', { orgId, failed });
  }
  return sent;
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const existing = grouped.get(id);
    if (existing) existing.push(row);
    else grouped.set(id, [row]);
  }
  return grouped;
}

// Vercel Cron invokes scheduled paths with GET.
export { POST as GET };
