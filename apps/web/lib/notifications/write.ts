/**
 * Writing notifications (PM-350) — the side-effect seam the pure builders feed.
 *
 * Every write is best-effort: a notification that fails to land must never fail the
 * ask, the decision, or the cron that triggered it. Failures are logged (so they are
 * observable) and swallowed, exactly like the audit-log helper alongside these routes.
 *
 * These run through the SERVICE ROLE (they fan out to other people's rows, which RLS
 * would forbid). All targeting is derived server-side from the request's own recipient
 * columns and the org's members — never from anything the client sent.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@procuremate/shared-types';
import { logger } from '@/lib/logger';
import {
  loadLowStockAudience,
  loadReviewNoticeAudience,
  type LowStockRecipient,
} from '@/lib/notifications/audience';
import { loadReorderBoard } from '@/lib/buy/reorder-board-load';
import { sendEmail } from '@/lib/email/resend';
import { lowStockEmail } from '@/lib/email/templates';
import { getEnv } from '@/lib/env';
import {
  buildLowStockNotice,
  lowStockHeadline,
  lowStockHrefFor,
  lowStockLinks,
  type LowStockProduct,
} from '@/lib/inventory/low-stock-notice';
import {
  LOW_STOCK_STATE_KEY,
  parseLowStockState,
  planLowStockNotice,
  type ExistingLowStockRow,
} from '@/lib/notifications/low-stock-plan';
import {
  askedNotification,
  answeredNotification,
  lowStockNotification,
  reviewQueueNotification,
  standingNotification,
  type NotificationInsert,
  type StandingKind,
} from '@/lib/notifications/build';
import {
  extraReviewNoticeIds,
  planReviewNotice,
  reviewQueueNoticeContent,
  type ExistingReviewNotice,
  type ReviewCardNotice,
  type ReviewNoticeMode,
} from '@/lib/notifications/review-notice';

interface Service {
  from: SupabaseClient['from'];
}

/** The standing kinds the crons keep in sync, in a stable order. */
const STANDING_KINDS: readonly StandingKind[] = ['camera_offline'];

/** Admins are the fallback audience for anything not addressed to a person or a
 *  building — the same set the daily digest emails. */
async function loadAdminIds(service: Service, orgId: string): Promise<string[]> {
  const { data, error } = await service
    .from('users')
    .select('id')
    .eq('organization_id', orgId)
    .in('role', ['owner', 'manager'])
    .is('removed_at', null);
  if (error) throw new Error(error.message);
  return (data ?? []).map((u) => u.id as string);
}

/**
 * Who an ask notifies: the named person, else everyone who covers the addressed
 * building, else the admins. A person-addressed ask still also reaches their building
 * (recipient_location_id is set as the fallback), so being out doesn't silence it.
 */
async function resolveAskTargets(
  service: Service,
  orgId: string,
  recipientUserId: string | null,
  recipientLocationId: string | null,
): Promise<string[]> {
  if (recipientUserId) {
    const targets = new Set<string>([recipientUserId]);
    // The building fallback: whoever covers the named person's building also sees it.
    if (recipientLocationId) {
      for (const id of await loadBuildingCoverIds(service, orgId, recipientLocationId)) {
        targets.add(id);
      }
    }
    return [...targets];
  }
  if (recipientLocationId) {
    const cover = await loadBuildingCoverIds(service, orgId, recipientLocationId);
    return cover.length > 0 ? cover : loadAdminIds(service, orgId);
  }
  return loadAdminIds(service, orgId);
}

async function loadBuildingCoverIds(
  service: Service,
  orgId: string,
  locationId: string,
): Promise<string[]> {
  const { data, error } = await service
    .from('users')
    .select('id')
    .eq('organization_id', orgId)
    .eq('home_location_id', locationId)
    .is('removed_at', null);
  if (error) throw new Error(error.message);
  return (data ?? []).map((u) => u.id as string);
}

interface AskedRow {
  id: string;
  organization_id: string;
  room_id: string;
  display_name: string;
  quantity: number;
  requested_by: string | null;
  requested_by_name: string | null;
  recipient_user_id: string | null;
  recipient_location_id: string | null;
}

/**
 * One notice per recipient per ask (PM-350). Rows are per-ask so each can name its
 * own person; the feed folds them by room on display. The asker is never notified of
 * their own ask.
 */
export async function notifyRequestsAsked(service: Service, requestIds: string[]): Promise<void> {
  if (requestIds.length === 0) return;
  try {
    const { data: reqs, error } = await service
      .from('stock_requests')
      .select(
        'id, organization_id, room_id, display_name, quantity, requested_by, requested_by_name, recipient_user_id, recipient_location_id',
      )
      .in('id', requestIds);
    if (error) throw new Error(error.message);
    const rows = (reqs ?? []) as AskedRow[];
    if (rows.length === 0) return;

    // Room name + building for context, resolved once.
    const roomIds = [...new Set(rows.map((r) => r.room_id))];
    const { data: rooms, error: roomsErr } = await service
      .from('rooms')
      .select('id, name, location_id, locations(name)')
      .in('id', roomIds);
    if (roomsErr) throw new Error(roomsErr.message);
    const roomMeta = new Map<string, { name: string; buildingName: string | null }>();
    for (const r of (rooms ?? []) as {
      id: string;
      name: string;
      location_id: string | null;
      locations: { name: string } | { name: string }[] | null;
    }[]) {
      const loc = Array.isArray(r.locations) ? r.locations[0] : r.locations;
      roomMeta.set(r.id, { name: r.name, buildingName: loc?.name ?? null });
    }

    const inserts: NotificationInsert[] = [];
    for (const req of rows) {
      const targets = await resolveAskTargets(
        service,
        req.organization_id,
        req.recipient_user_id,
        req.recipient_location_id,
      );
      const meta = roomMeta.get(req.room_id);
      for (const userId of targets) {
        if (userId === req.requested_by) continue; // don't ping the asker about their own ask
        inserts.push(
          askedNotification({
            organizationId: req.organization_id,
            userId,
            askerName: req.requested_by_name ?? '',
            itemName: req.display_name,
            quantity: req.quantity,
            roomName: meta?.name ?? 'a room',
            buildingName: meta?.buildingName ?? null,
            roomId: req.room_id,
          }),
        );
      }
    }
    await insertNotifications(service, inserts);
  } catch (err) {
    logger.error('notifications: notifyRequestsAsked failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The person who asked (only if they were signed in — a guest asker has no bell)
 * learns the hub's decision. One row, standing on its own.
 */
export async function notifyRequestAnswered(
  service: Service,
  input: { requestId: string; decision: 'approved' | 'denied'; deciderName: string },
): Promise<void> {
  try {
    const { data: req, error } = await service
      .from('stock_requests')
      .select('id, organization_id, room_id, display_name, requested_by, rooms(name)')
      .eq('id', input.requestId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!req?.requested_by) return; // guest asker: nowhere to reach them but the QR
    const room = Array.isArray(req.rooms) ? req.rooms[0] : req.rooms;
    await insertNotifications(service, [
      answeredNotification({
        organizationId: req.organization_id,
        userId: req.requested_by,
        deciderName: input.deciderName,
        itemName: req.display_name,
        decision: input.decision,
        requestId: req.id,
        roomName: room?.name ?? null,
      }),
    ]);
  } catch (err) {
    logger.error('notifications: notifyRequestAnswered failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Keep the standing org signal (offline cameras) in the bell for every admin,
 * agreeing with the emails. Idempotent: the prior standing rows for these kinds
 * are cleared and rewritten each run, so re-running never stacks duplicates and a
 * cleared signal (count 0) simply disappears. The review queue has its own writer,
 * `refreshReviewQueueNotice`, below.
 */
export async function syncStandingNotifications(
  service: Service,
  orgId: string,
  // Partial on purpose: a kind is present only when its source read SUCCEEDED. An
  // omitted kind is "unknown", not "zero" — the sync leaves that kind's existing rows
  // untouched, so a transient read failure never DELETES a standing notice and lets an
  // admin believe they're all-clear when a signal simply couldn't be counted.
  signals: Partial<Record<StandingKind, number>>,
  // An explicit audience for callers that ALSO email this signal and use these
  // rows as their "already told them" ledger (helper-health). Passing the same
  // set to both is what stops the ledger and the email disagreeing — see
  // lib/notifications/audience.ts and PM-425. Omitted, the admin set is used.
  opts?: { audienceUserIds?: string[] },
): Promise<void> {
  try {
    const admins = opts?.audienceUserIds ?? (await loadAdminIds(service, orgId));
    if (admins.length === 0) return;
    for (const kind of STANDING_KINDS) {
      const count = signals[kind];
      if (count === undefined) continue; // read failed / unknown — leave prior rows as-is
      // Clear the prior standing rows for this kind (read or unread) so exactly one
      // fresh row per admin survives — no daily pile-up.
      const { error: delErr } = await service
        .from('notifications')
        .delete()
        .eq('organization_id', orgId)
        .eq('kind', kind)
        .in('user_id', admins);
      if (delErr) throw new Error(delErr.message);
      if (count <= 0) continue;
      await insertNotifications(
        service,
        admins.map((userId) =>
          standingNotification({ organizationId: orgId, userId, kind, count }),
        ),
      );
    }
  } catch (err) {
    logger.error('notifications: syncStandingNotifications failed', {
      orgId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

type ReviewService = Pick<SupabaseClient<Database>, 'from'>;

/** Enough rows to see every audience member's notice plus any strays. */
const REVIEW_NOTICE_READ_LIMIT = 500;

async function loadReviewNotices(
  service: ReviewService,
  orgId: string,
  userIds?: readonly string[],
): Promise<ExistingReviewNotice[]> {
  let query = service
    .from('notifications')
    .select('id, user_id, created_at')
    .eq('organization_id', orgId)
    .eq('kind', 'needs_review');
  if (userIds) query = query.in('user_id', [...userIds]);
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(REVIEW_NOTICE_READ_LIMIT);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: row.id,
    userId: row.user_id,
    createdAt: row.created_at,
  }));
}

/**
 * Keep the organization's one review-queue notice true to the queue (spec:
 * docs/superpowers/specs/2026-10-12-desktop-camera-review-alert.md). Called when the
 * camera files a new card (`new_card`), after every decision (`decided`) and by the
 * daily cron (`daily`); the only writer of `needs_review`. The audience is everyone
 * who can answer camera cards (`loadReviewNoticeAudience`).
 *
 * The Desktop app shows a system notification for each unread row id it has not seen,
 * so this decides ids: for a new card inside the quiet window
 * (`REVIEW_ALERT_MIN_INTERVAL_MS`) the row is updated in place; after it, the row is
 * re-issued under a new id. The bound lives in the rows' own `created_at`, so every
 * serverless instance reads the same state, and a re-issue is one conditional UPDATE
 * keyed on the old id: whichever instance commits first changes the id, and the
 * other's statement matches nothing. A decision or the daily pass never re-issues a
 * row, and a row someone has read stays read.
 *
 * The 5-minute limit spaces banners only while cards keep waiting. An empty queue
 * deletes every row, which ends that run: the next card always gets a fresh id and
 * its own banner, even inside 5 minutes. Keeping a row to hold the clock would hide
 * that card, because the Desktop counts a read row's id as seen and never banners an
 * id twice; a missed alert for a waiting card is worse than an extra one.
 *
 * Best-effort like every writer here: failures are logged and swallowed.
 */
export async function refreshReviewQueueNotice(
  service: ReviewService,
  orgId: string,
  input: { count: number; card?: ReviewCardNotice | null; now?: Date; mode?: ReviewNoticeMode },
): Promise<void> {
  try {
    if (input.count <= 0) {
      const { error } = await service
        .from('notifications')
        .delete()
        .eq('organization_id', orgId)
        .eq('kind', 'needs_review');
      if (error) throw new Error(error.message);
      return;
    }
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const plan = planReviewNotice({
      audience: await loadReviewNoticeAudience(service, orgId),
      existing: await loadReviewNotices(service, orgId),
      now: now.getTime(),
      mode: input.mode ?? 'new_card',
    });
    const { title, href } = reviewQueueNoticeContent({
      count: input.count,
      card: input.card ?? null,
    });

    if (plan.remove.length > 0) {
      const { error } = await service
        .from('notifications')
        .delete()
        .eq('organization_id', orgId)
        .in('id', plan.remove);
      if (error) throw new Error(error.message);
    }
    for (const row of plan.reissue) {
      const { error } = await service
        .from('notifications')
        .update({ id: randomUUID(), title, href, context: null, created_at: nowIso, read_at: null })
        .eq('organization_id', orgId)
        .eq('id', row.id)
        .lte('created_at', plan.cutoffIso);
      if (error) throw new Error(error.message);
    }
    if (plan.update.length > 0) {
      const words = { title, href, context: null };
      const { error } = await service
        .from('notifications')
        .update(plan.keepReadState ? words : { ...words, read_at: null })
        .eq('organization_id', orgId)
        .in('id', plan.update);
      if (error) throw new Error(error.message);
    }
    if (plan.insert.length > 0) {
      const rows = plan.insert.map((userId) => ({
        ...reviewQueueNotification({ organizationId: orgId, userId, title, href }),
        created_at: nowIso,
      }));
      const { error } = await service.from('notifications').insert(rows);
      if (error) throw new Error(error.message);
      // Nothing makes a first insert atomic without a unique index, so two first
      // cards at once can each insert a row. Both writers then remove the same
      // extras (`extraReviewNoticeIds`) and converge on one row per person.
      const extras = extraReviewNoticeIds(await loadReviewNotices(service, orgId, plan.insert));
      if (extras.length > 0) {
        const { error: dedupeError } = await service
          .from('notifications')
          .delete()
          .eq('organization_id', orgId)
          .in('id', extras);
        if (dedupeError) throw new Error(dedupeError.message);
      }
    }
  } catch (err) {
    logger.error('notifications: refreshReviewQueueNotice failed', {
      orgId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Enough rows to see every audience member's notice plus any strays. */
const LOW_STOCK_NOTICE_READ_LIMIT = 500;

/** A person's low-stock row with the words it shows, to skip rewriting what is unchanged. */
interface LowStockRow extends ExistingLowStockRow {
  title: string;
  context: string | null;
  href: string;
}

async function loadLowStockRows(
  service: ReviewService,
  orgId: string,
  userIds?: readonly string[],
): Promise<LowStockRow[]> {
  let query = service
    .from('notifications')
    .select('id, user_id, created_at, title, context, href')
    .eq('organization_id', orgId)
    .eq('kind', 'low_stock');
  if (userIds) query = query.in('user_id', [...userIds]);
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(LOW_STOCK_NOTICE_READ_LIMIT);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: row.id,
    userId: row.user_id,
    createdAt: row.created_at,
    title: row.title,
    context: row.context,
    href: row.href,
  }));
}

/** What a refresh found: how many products the engine says to buy. */
export interface LowStockRefresh {
  shortProducts: number;
}

/**
 * Keep the organization's low-stock notice true to the reorder engine: one row per
 * person in the audience (`loadLowStockAudience`, staff included), the words from
 * `buildLowStockNotice` and the link chosen per person (the cart for those who can
 * use Restock, the item otherwise). The only writer of `low_stock`: the per-minute
 * sweep, every review decision, the writes the sweep cannot see (removing, restoring,
 * moving a room, the alert switch and its unsubscribe link) and the daily cron all
 * call it, so the bell, the email and the Buy board cannot disagree.
 *
 * `planLowStockNotice` decides the ids: a product going short gives every row a new
 * id (the Desktop banners it) unless that product is inside its limit (already
 * bannered that UTC day or within the last hour), anything else rewrites in place
 * (rows already saying the same thing are left alone), and nothing short deletes every
 * row. The newly short products are emailed under the same per-product limit, to
 * owners and managers only: the email's one-click unsubscribe turns
 * `notify_low_stock` off for the whole organization, so only the people who may
 * change that switch get it. The short set and the email and banner marks live in
 * `org_settings` (`LOW_STOCK_STATE_KEY`), the same place other crons keep run state.
 *
 * `notify_low_stock` off clears the rows and sends nothing. Best-effort like every
 * writer here: failures are logged and swallowed, and the result is null.
 */
export async function refreshLowStockNotice(
  service: ReviewService,
  orgId: string,
  opts: { now?: Date; appUrl?: string } = {},
): Promise<LowStockRefresh | null> {
  try {
    const now = opts.now ?? new Date();
    const org = await service
      .from('organizations')
      .select('name, notify_low_stock, deleted_at')
      .eq('id', orgId)
      .maybeSingle();
    if (org.error) throw new Error(org.error.message);
    if (!org.data || org.data.deleted_at) return null;
    const notify = org.data.notify_low_stock !== false;

    const [board, audience, existing, saved] = await Promise.all([
      loadReorderBoard(service, orgId),
      loadLowStockAudience(service, orgId),
      loadLowStockRows(service, orgId),
      service
        .from('org_settings')
        .select('value')
        .eq('organization_id', orgId)
        .eq('key', LOW_STOCK_STATE_KEY)
        .maybeSingle(),
    ]);
    if (saved.error) throw new Error(saved.error.message);
    const notice = buildLowStockNotice(board);
    const previous = parseLowStockState(saved.data?.value);
    const nowIso = now.toISOString();
    const plan = planLowStockNotice({
      currentKeys: notify ? (notice?.productKeys ?? []) : [],
      previous,
      existing,
      audience: audience.map((recipient) => recipient.userId),
      now: nowIso,
    });

    if (plan.remove.length > 0) {
      const { error } = await service
        .from('notifications')
        .delete()
        .eq('organization_id', orgId)
        .in('id', plan.remove);
      if (error) throw new Error(error.message);
    }
    if (notify && notice) {
      const canRestock = new Map(audience.map((r) => [r.userId, r.canRestock]));
      const hrefFor = (userId: string) => lowStockHrefFor(notice, canRestock.get(userId) ?? false);
      const words = { title: notice.title, context: notice.context };
      for (const row of plan.reissue) {
        // Keyed on the old id: if two refreshes race, the first changes the id and
        // the other's statement matches nothing, so nobody gets two rows.
        const { error } = await service
          .from('notifications')
          .update({
            id: randomUUID(),
            ...words,
            href: hrefFor(row.userId),
            created_at: nowIso,
            read_at: null,
          })
          .eq('organization_id', orgId)
          .eq('id', row.id);
        if (error) throw new Error(error.message);
      }
      const shown = new Map(existing.map((row) => [row.id, row]));
      for (const row of plan.update) {
        const href = hrefFor(row.userId);
        const before = shown.get(row.id);
        // Most refreshes change nothing: leave a row that already says this alone.
        if (
          before?.title === words.title &&
          before.context === words.context &&
          before.href === href
        ) {
          continue;
        }
        const { error } = await service
          .from('notifications')
          .update({ ...words, href })
          .eq('organization_id', orgId)
          .eq('id', row.id);
        if (error) throw new Error(error.message);
      }
      if (plan.insert.length > 0) {
        const rows = plan.insert.map((userId) => ({
          ...lowStockNotification({
            organizationId: orgId,
            userId,
            ...words,
            href: hrefFor(userId),
          }),
          created_at: nowIso,
          // A product inside its banner limit comes back read: it is in the bell, but
          // the Desktop does not banner the same dip twice.
          read_at: plan.banner ? null : nowIso,
        }));
        const { error } = await service.from('notifications').insert(rows);
        if (error) throw new Error(error.message);
        // Two first refreshes at once can each insert; both then keep each person's
        // newest row and converge on one.
        const extras = planLowStockNotice({
          currentKeys: plan.nextState.keys,
          previous: plan.nextState,
          existing: await loadLowStockRows(service, orgId, plan.insert),
          audience: plan.insert,
          now: nowIso,
        }).remove;
        if (extras.length > 0) {
          const { error: dedupeError } = await service
            .from('notifications')
            .delete()
            .eq('organization_id', orgId)
            .in('id', extras);
          if (dedupeError) throw new Error(dedupeError.message);
        }
      }
    }

    if (JSON.stringify(previous) !== JSON.stringify(plan.nextState)) {
      // eslint-disable-next-line no-restricted-syntax -- service-role run state, like the buy-agent sweeps
      const { error } = await service.from('org_settings').upsert(
        {
          organization_id: orgId,
          key: LOW_STOCK_STATE_KEY,
          value: plan.nextState as unknown as Json,
          updated_at: nowIso,
        },
        { onConflict: 'organization_id,key' },
      );
      if (error) throw new Error(error.message);
    }

    if (notify && notice && plan.emailKeys.length > 0) {
      await emailLowStock({
        orgId,
        organizationName: org.data.name,
        products: notice.products.filter((p) => plan.emailKeys.includes(p.productKey)),
        audience,
        today: nowIso.slice(0, 10),
        appUrl: opts.appUrl ?? getEnv().NEXT_PUBLIC_APP_URL ?? null,
      });
    }
    return { shortProducts: notice?.productKeys.length ?? 0 };
  } catch (err) {
    logger.error('notifications: refreshLowStockNotice failed', {
      orgId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * One email per owner or manager with an address: the products that just went short,
 * and the same link their bell row opens (the cart when they can use Restock, the
 * item otherwise). Staff still get the bell row and the Desktop banner. The idempotency key names the day
 * and the products, so a racing second refresh sends nothing new.
 */
async function emailLowStock(input: {
  orgId: string;
  organizationName: string;
  products: LowStockProduct[];
  audience: readonly LowStockRecipient[];
  today: string;
  appUrl: string | null;
}): Promise<void> {
  if (input.products.length === 0) return;
  if (!input.appUrl) {
    logger.warn('notifications: low-stock email skipped, no app URL', { orgId: input.orgId });
    return;
  }
  const headline = lowStockHeadline(input.products);
  const links = lowStockLinks(input.products);
  const single = input.products.length === 1;
  const fingerprint = createHash('sha256')
    .update(input.products.map((p) => p.productKey).join('|'))
    .digest('hex')
    .slice(0, 16);
  for (const recipient of input.audience) {
    // The unsubscribe link turns the alert off for the organization: only the people
    // who may change that switch get the email.
    if (!recipient.email || !recipient.getsEmail) continue;
    const actionLabel = recipient.canRestock
      ? single
        ? 'Restock it'
        : 'See what to buy'
      : single
        ? 'Open the item'
        : 'See what is low';
    const result = await sendEmail({
      to: recipient.email,
      unsubscribe: { orgId: input.orgId, category: 'low_stock' },
      idempotencyKey: `low-stock/${input.orgId}/${recipient.userId}/${input.today}/${fingerprint}`,
      ...lowStockEmail({
        organizationName: input.organizationName,
        headline,
        items: input.products.map((p) => ({
          name: p.productName,
          buildingNames: p.buildingNames,
          on_hand: p.onHand,
          target: p.target,
          buy: p.buyQty,
        })),
        actionUrl: `${input.appUrl}${lowStockHrefFor(links, recipient.canRestock)}`,
        actionLabel,
        appUrl: input.appUrl,
      }),
    });
    if (!result.ok && !result.suppressed) {
      logger.error('notifications: low-stock email failed to send', {
        orgId: input.orgId,
        reason: result.error,
      });
    }
  }
}

/** Bulk insert, chunked so a very large fan-out stays within one statement's limits. */
async function insertNotifications(service: Service, rows: NotificationInsert[]): Promise<void> {
  if (rows.length === 0) return;
  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const { error } = await service.from('notifications').insert(rows.slice(i, i + CHUNK));
    if (error) throw new Error(error.message);
  }
}
