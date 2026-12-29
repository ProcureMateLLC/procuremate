import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/resend';
import { isSuppressed, loadSuppressed } from '@/lib/email/suppression';
import { dailySummaryEmail } from '@/lib/email/templates';
import { dailyDigestHasContent } from '@/lib/notifications/digest';
import { refreshLowStockNotice, refreshReviewQueueNotice } from '@/lib/notifications/write';
import { ok } from '@/lib/api/respond';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { withCronMonitor } from '@/lib/observability/cron';
import { getRequestOrigin } from '@/lib/url/origin';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { evidenceRetentionCutoffIso } from '@/lib/cameras/event-visibility';
import { loadPendingInferenceCount } from '@/lib/review/count';
import {
  CAMERA_STALE_AFTER_MS,
  expectedToReport,
  isCameraStale,
} from '@/lib/cameras/offline-alerts';
import { monitoringResumedAt } from '@/lib/cameras/device-info';
import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import { BROWSER_CAMERA_CONNECTION_TYPES } from '@/lib/cameras/connection-type';
import { OPEN_STATUSES } from '@/lib/requests/hub-run-load';

/**
 * Daily cron job. Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`. For each
 * organization (per its preferences):
 *   - refreshes the live low-stock alert through its only writer,
 *     `refreshLowStockNotice` (bell rows, and an email for anything newly short), the
 *     same one the per-minute sweep runs, so the daily pass and the live one cannot
 *     disagree;
 *   - refreshes the review-queue notice;
 *   - emails every admin (owner + manager) the opt-in daily summary.
 * Camera-outage email belongs exclusively to /api/cron/helper-health, which
 * sends on the transition into an outage instead of repeating every day.
 */

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
/** Organizations refreshed at once, so a large recipient list cannot fan out unbounded. */
const ORG_BATCH = 8;

interface OrgPrefs {
  name: string;
  notify_review_queue?: boolean;
  notify_daily_summary?: boolean;
}

/** A change the camera made on its own or a person approved from a camera reading. */
const CAMERA_CHANGE_SOURCE = 'camera';

export async function GET(req: NextRequest) {
  const limited = await checkRateLimit(
    rateLimiters.webhook,
    `cron-notifications:${getClientIp(req)}`,
  );
  if (limited) return limited;
  const unauthorized = requireCronSecret(req);
  if (unauthorized) return unauthorized;

  return withCronMonitor('notifications', async () => {
    const appUrl = getRequestOrigin(req);
    const supabase = createServiceRoleClient();

    // One round-trip each — bulk-fetch and group in memory.
    // Same staleness rule as the 15-minute /api/cron/helper-health sweep, so the daily
    // digest and the fast alert can never disagree about which cameras are offline.
    const digestNow = new Date();
    const offlineCutoff = new Date(digestNow.getTime() - CAMERA_STALE_AFTER_MS).toISOString();
    const dayCutoff = new Date(Date.now() - ONE_DAY_MS).toISOString();

    const [
      { data: owners, error: ownersErr },
      { data: offlineCams, error: camsErr },
      { data: changesToday, error: changesErr },
      { data: pendingReview, error: reviewErr },
      { data: waitingRequests, error: waitingErr },
      { data: cameraAdds, error: cameraAddsErr },
    ] = await Promise.all([
      supabase
        .from('users')
        .select(
          'id, email, organization_id, organizations!users_organization_id_fkey(name, notify_review_queue, notify_daily_summary)',
        )
        // Admins (owner + manager) are equal, so both receive the org's
        // daily summary — not just the owner (canAdminister parity).
        .in('role', ['owner', 'manager'])
        .is('removed_at', null),
      supabase
        .from('cameras')
        .select(
          'organization_id, label, last_seen_at, device_info, connection_type, frame_egress_acknowledged_at, frame_egress_acknowledged_by, frame_egress_consent_version',
        )
        // Include never-connected cameras (last_seen_at IS NULL): a plain `<`
        // comparison drops nulls, so the dashboard would flag them offline while
        // the owner never got the email.
        .or(`last_seen_at.is.null,last_seen_at.lt.${offlineCutoff}`)
        .eq('status', 'active')
        // Filter retired browsers here, then use expectedToReport below for
        // consent too: the digest and fast sweep share one reporting rule.
        .not('connection_type', 'in', `(${BROWSER_CAMERA_CONNECTION_TYPES.join(',')})`),
      supabase
        .from('inventory_changes')
        .select('organization_id, source, quantity_delta, inventory_items(display_name)')
        .gte('created_at', dayCutoff),
      // Reviewable means photo-backed and inside the snapshot retention window
      // (PM-457) — the digest must not claim decisions the queue will not show.
      supabase
        .from('camera_events')
        .select('organization_id', { count: 'exact', head: false })
        .eq('status', 'needs_review')
        .not('snapshot_url', 'is', null)
        .gte('created_at', evidenceRetentionCutoffIso()),
      // Requests still waiting on somebody. Org-wide (no viewer filter): the
      // digest goes to owners and managers, who see every room's requests.
      // Reuses the Requests page's own OPEN_STATUSES so the digest and the
      // sidebar badge can never disagree about what "waiting" means.
      supabase.from('stock_requests').select('organization_id').in('status', OPEN_STATUSES),
      // Products a person added to a room from a camera reading today. The reading
      // closes as rejected with this resolution; its own change is never applied.
      supabase
        .from('inference_results')
        .select('organization_id')
        .eq('status', 'rejected')
        .eq('summary->>review_resolution', 'added_to_room')
        .gte('reviewed_at', dayCutoff),
    ]);

    // If the recipients query itself failed, fail the run loudly — otherwise a DB
    // error looks identical to "no admins to notify" and the cron reports healthy
    // while every org silently stops receiving alerts.
    if (ownersErr) throw ownersErr;

    // Hard bounces / spam complaints. `sendEmail` enforces this on every message
    // anyway; loading the set once here is a FAST PATH so a suppressed owner
    // costs one in-memory check instead of a lookup per email. Same helper, same
    // normalization, so the two can never disagree. Fails open (see loadSuppressed).
    const suppressedSet = await loadSuppressed(
      (owners ?? []).map((o) => o.email).filter((e): e is string => Boolean(e)),
    );

    // Every one of these degrades to empty rather than failing the run, so each
    // has to SAY it failed: a failed inventory_changes read once mailed customers
    // an affirmative "0 events today" — a false statement, with not one log line.
    if (camsErr) {
      logger.error('cron/notifications: offline-camera read failed', { message: camsErr.message });
    }
    if (reviewErr) {
      logger.error('cron/notifications: review-queue read failed; section omitted', {
        message: reviewErr.message,
      });
    }
    if (changesErr) {
      logger.error('cron/notifications: activity read failed; daily summary suppressed', {
        message: changesErr.message,
      });
    }
    if (cameraAddsErr) {
      logger.error('cron/notifications: camera add read failed; daily summary suppressed', {
        message: cameraAddsErr.message,
      });
    }
    const camsByOrg = new Map<string, NonNullable<typeof offlineCams>>();
    for (const cam of offlineCams ?? []) {
      if (
        !expectedToReport({
          status: 'active',
          connectionType: cam.connection_type,
          clipConsentCurrent: hasCurrentClipConsent(cam),
        }) ||
        // The query finds old frames; a just-confirmed or just-resumed camera
        // still has the whole window to report (the fast sweep's own rule).
        !isCameraStale(
          {
            connectionType: cam.connection_type,
            lastSeenAt: cam.last_seen_at,
            clipConsentAt: cam.frame_egress_acknowledged_at,
            monitoringResumedAt: monitoringResumedAt(cam.device_info) ?? null,
          },
          digestNow,
        )
      )
        continue;
      const arr = camsByOrg.get(cam.organization_id) ?? [];
      arr.push(cam);
      camsByOrg.set(cam.organization_id, arr);
    }

    // Aggregate daily activity per org for the digest.
    const todayByOrg = new Map<
      string,
      {
        eventsToday: number;
        cameraCounts: number;
        inflows: Map<string, { quantity: number; source: string }>;
        outflows: Map<string, { quantity: number; source: string }>;
      }
    >();
    for (const c of changesToday ?? []) {
      const item = Array.isArray(c.inventory_items) ? c.inventory_items[0] : c.inventory_items;
      const name = item?.display_name ?? 'Unknown';
      const entry = todayByOrg.get(c.organization_id) ?? {
        eventsToday: 0,
        cameraCounts: 0,
        inflows: new Map(),
        outflows: new Map(),
      };
      entry.eventsToday += 1;
      if (c.source === CAMERA_CHANGE_SOURCE) entry.cameraCounts += 1;
      const bucket = c.quantity_delta > 0 ? entry.inflows : entry.outflows;
      const existing = bucket.get(name) ?? { quantity: 0, source: c.source };
      existing.quantity += Math.abs(c.quantity_delta);
      bucket.set(name, existing);
      todayByOrg.set(c.organization_id, entry);
    }
    const cameraAddsByOrg = new Map<string, number>();
    for (const row of cameraAdds ?? []) {
      cameraAddsByOrg.set(row.organization_id, (cameraAddsByOrg.get(row.organization_id) ?? 0) + 1);
    }

    const reviewByOrg = new Map<string, number>();
    for (const r of pendingReview ?? []) {
      reviewByOrg.set(r.organization_id, (reviewByOrg.get(r.organization_id) ?? 0) + 1);
    }

    // Each org's prefs once, keyed by org, first seen. The bell refreshes below need
    // no email address, so an org whose admins have none still gets them.
    const orgPrefs = new Map<string, OrgPrefs>();
    for (const owner of owners ?? []) {
      const org = Array.isArray(owner.organizations) ? owner.organizations[0] : owner.organizations;
      if (org && !orgPrefs.has(owner.organization_id)) {
        orgPrefs.set(owner.organization_id, org as OrgPrefs);
      }
    }
    const orgIds = [...orgPrefs.keys()];

    // Bound each tenant's inference backlog exactly as the queue does, and refresh its
    // low-stock alert through the alert's only writer. Small batches, so a large
    // recipient list cannot fan out without a limit. A refresh that failed answers
    // null: that org's digest is skipped rather than claiming "0 low".
    const inferenceReviewFailures = new Set<string>();
    const lowStockByOrg = new Map<string, number | null>();
    for (let start = 0; start < orgIds.length; start += ORG_BATCH) {
      await Promise.all(
        orgIds.slice(start, start + ORG_BATCH).map(async (organizationId) => {
          try {
            const count = await loadPendingInferenceCount(supabase, organizationId);
            reviewByOrg.set(organizationId, (reviewByOrg.get(organizationId) ?? 0) + count);
          } catch {
            inferenceReviewFailures.add(organizationId);
            logger.error('cron/notifications: inference review count failed; signal omitted', {
              organizationId,
            });
          }
          const lowStock = await refreshLowStockNotice(supabase, organizationId, {
            now: digestNow,
            appUrl,
          });
          lowStockByOrg.set(organizationId, lowStock?.shortProducts ?? null);
        }),
      );
    }

    // A failed read must not read as "nobody is waiting" — that would let a
    // digest go out claiming all-clear while people are blocked. Count zero and
    // say so instead.
    if (waitingErr) {
      logger.warn('cron/notifications: waiting-request read failed; reporting 0', {
        error: waitingErr.message,
      });
    }
    const waitingByOrg = new Map<string, number>();
    for (const r of waitingRequests ?? []) {
      waitingByOrg.set(r.organization_id, (waitingByOrg.get(r.organization_id) ?? 0) + 1);
    }

    const sent = { dailySummary: 0 };
    let suppressedSkipped = 0;
    let failed = 0;

    /**
     * Count and NAME a failed send. A bare `if (r.ok) count += 1` with no else
     * made a rotated RESEND_API_KEY or a Resend outage look like an all-zero,
     * healthy run.
     */
    const record = (
      orgId: string,
      r: { ok: boolean; suppressed?: boolean; error?: string },
    ): boolean => {
      if (r.ok) return true;
      failed += 1;
      logger.error('cron/notifications: digest email failed to send', {
        kind: 'daily_summary',
        orgId,
        suppressed: r.suppressed === true,
        reason: r.error,
      });
      return false;
    };
    for (const owner of owners ?? []) {
      const prefs = orgPrefs.get(owner.organization_id);
      if (!prefs || !owner.email) continue;
      // A hard-bounced / complained address is undeliverable everywhere — skip the rest
      // of this recipient's email for the run (checked once, not per email). The bell
      // refreshes still run: suppression only gates email, not in-app notices.
      if (isSuppressed(owner.email, suppressedSet)) {
        suppressedSkipped += 1;
        continue;
      }

      // Daily summary (opt-in). Skipped entirely when one of its reads failed: the
      // digest would otherwise tell customers "0 events today" or "0 low" as fact.
      // Sending nothing is recoverable; mailing a confident falsehood is not.
      const lowStockCount = lowStockByOrg.get(owner.organization_id);
      if (
        prefs.notify_daily_summary &&
        !changesErr &&
        !reviewErr &&
        !cameraAddsErr &&
        !inferenceReviewFailures.has(owner.organization_id) &&
        lowStockCount !== null &&
        lowStockCount !== undefined
      ) {
        const today = todayByOrg.get(owner.organization_id);
        const topInflows = topN(today?.inflows, 5);
        const topOutflows = topN(today?.outflows, 5);
        const pending = reviewByOrg.get(owner.organization_id) ?? 0;
        const totals = {
          eventsToday: today?.eventsToday ?? 0,
          pendingReview: pending,
          lowStockCount,
          offlineCameras: camsByOrg.get(owner.organization_id)?.length ?? 0,
          requestsWaiting: waitingByOrg.get(owner.organization_id) ?? 0,
          camera: {
            updatedCounts: today?.cameraCounts ?? 0,
            addedProducts: cameraAddsByOrg.get(owner.organization_id) ?? 0,
            needLook: pending,
          },
        };
        // Don't auto-send a contextless digest (all-zero "today at a glance",
        // no inflows/outflows) — skip when there's nothing to report (PM-226).
        const hasContent = dailyDigestHasContent({
          ...totals,
          inflowCount: topInflows.length,
          outflowCount: topOutflows.length,
        });
        if (hasContent) {
          const r = await sendEmail({
            to: owner.email,
            unsubscribe: { orgId: owner.organization_id, category: 'daily_summary' },
            idempotencyKey: `daily-summary/${owner.organization_id}/${owner.id}/${dayCutoff.slice(0, 10)}`,
            ...dailySummaryEmail({
              organizationName: prefs.name,
              date: new Date().toLocaleDateString(),
              totals,
              topInflows,
              topOutflows,
              appUrl: appUrl,
            }),
          });
          if (record(owner.organization_id, r)) sent.dailySummary += 1;
        }
      }
    }

    // The review queue's notice goes through the same writer a new camera card uses
    // (one row per person, folded and rate-limited for the Desktop's system
    // notifications), so the daily pass and the live one cannot disagree. In `daily`
    // mode it only corrects the words in place, keeps read state and gives a first row
    // to anyone who has none: an unchanged backlog raises no new Desktop banner. A
    // failed count is skipped, never written as 0, which would delete the notice.
    //
    // `camera_offline` is deliberately not touched here: /api/cron/helper-health owns
    // that kind and re-syncs it every 15 minutes from `assessOfflineRisk`.
    for (const [orgId, prefs] of orgPrefs) {
      if (!reviewErr && !inferenceReviewFailures.has(orgId)) {
        await refreshReviewQueueNotice(supabase, orgId, {
          count: (prefs.notify_review_queue ?? true) ? (reviewByOrg.get(orgId) ?? 0) : 0,
          mode: 'daily',
        });
      }
    }

    if (suppressedSkipped > 0) {
      logger.info('cron/notifications: skipped suppressed recipients', {
        count: suppressedSkipped,
      });
    }

    // A run that reached nobody is not a healthy run, and until this every
    // signal said it was.
    if (failed > 0 && sent.dailySummary === 0) {
      logger.alert('cron/notifications: the daily digest reached nobody this run', { failed });
    }

    const lowStockRefreshed = [...lowStockByOrg.values()].filter((v) => v !== null).length;
    return ok({ ...sent, lowStockRefreshed, suppressedSkipped, failed });
  });
}

function topN(
  map: Map<string, { quantity: number; source: string }> | undefined,
  n: number,
): { name: string; quantity: number; source: string }[] {
  if (!map) return [];
  return Array.from(map.entries())
    .map(([name, v]) => ({ name, quantity: v.quantity, source: v.source }))
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, n);
}
