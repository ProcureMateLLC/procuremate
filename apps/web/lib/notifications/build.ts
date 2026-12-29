/**
 * Turning a thing that happened into the row a person sees (PM-350).
 *
 * Pure + Supabase-free. The IO shell (write.ts) resolves WHO each notice is for
 * and inserts what these builders return; these functions only decide the words,
 * the destination, and what folds together. Two rules from the feed layer hold
 * here too: name the person, and every notice has a next action (href).
 *
 * Titles are denormalised on purpose — a later rename must not rewrite the
 * sentence a person already read.
 */

import type { NotificationKind } from '@/lib/notifications/feed';

/** The org-level "standing" kinds a cron keeps in sync — a strict subset of
 *  NotificationKind. Named once so the cron's signals object and the writer's per-kind
 *  loop can't drift from this set. The review queue and low stock are NOT standing
 *  kinds: each has its own writer (`refreshReviewQueueNotice`, `refreshLowStockNotice`)
 *  that the live paths and the daily cron share. */
export type StandingKind = Extract<NotificationKind, 'camera_offline'>;

/** A row ready to insert. id / created_at / read_at are the database's to fill. */
export interface NotificationInsert {
  organization_id: string;
  user_id: string;
  kind: NotificationKind;
  title: string;
  context: string | null;
  href: string;
  collapse_key: string | null;
}

/** "Room 3 · Main Building", or just the room when the building is unknown. */
function placeLabel(roomName: string, buildingName: string | null): string {
  return buildingName ? `${roomName} · ${buildingName}` : roomName;
}

/** "× 12", or nothing at all for a single unit — one is not worth the noise. */
function qtySuffix(quantity: number): string {
  return quantity > 1 ? ` × ${quantity}` : '';
}

export function askedNotification(input: {
  organizationId: string;
  userId: string;
  askerName: string;
  itemName: string;
  quantity: number;
  roomName: string;
  buildingName: string | null;
  roomId: string;
}): NotificationInsert {
  const who = input.askerName.trim() || 'Someone';
  return {
    organization_id: input.organizationId,
    user_id: input.userId,
    kind: 'request_asked',
    title: `${who} asked for ${input.itemName}${qtySuffix(input.quantity)}`,
    context: placeLabel(input.roomName, input.buildingName),
    href: '/requests',
    // Fold every ask from one room into a single line on display — six asks from
    // Room 3 are one job, not six notices. The feed names the newest few and folds
    // the rest.
    collapse_key: `ask:${input.roomId}`,
  };
}

export function answeredNotification(input: {
  organizationId: string;
  userId: string;
  deciderName: string;
  itemName: string;
  decision: 'approved' | 'denied';
  requestId: string;
  roomName: string | null;
}): NotificationInsert {
  const verb = input.decision === 'approved' ? 'approved' : 'declined';
  const who = input.deciderName.trim() || 'The hub';
  return {
    organization_id: input.organizationId,
    user_id: input.userId,
    kind: 'request_answered',
    title: `${who} ${verb} your request for ${input.itemName}`,
    context: input.roomName,
    href: '/requests',
    // A decision on your ask is its own event; it never folds into another.
    collapse_key: `answered:${input.requestId}`,
  };
}

const STANDING: Record<StandingKind, { href: string; one: string; many: (n: number) => string }> = {
  camera_offline: {
    href: '/camera',
    one: '1 camera is offline',
    many: (n) => `${n} cameras are offline`,
  },
};

/**
 * The standing org signal — offline cameras (helper health). One notice per user per
 * kind, folded org-wide; the writer keeps it single by replacing the prior standing
 * row before inserting a fresh one.
 */
export function standingNotification(input: {
  organizationId: string;
  userId: string;
  kind: StandingKind;
  count: number;
}): NotificationInsert {
  const spec = STANDING[input.kind];
  return {
    organization_id: input.organizationId,
    user_id: input.userId,
    kind: input.kind,
    title: input.count === 1 ? spec.one : spec.many(input.count),
    context: null,
    href: spec.href,
    collapse_key: input.kind,
  };
}

/**
 * A person's one low-stock notice. The words come from `buildLowStockNotice`
 * (lib/inventory/low-stock-notice.ts) and the link is chosen per person: the cart
 * for those who can use Restock, the item otherwise.
 */
export function lowStockNotification(input: {
  organizationId: string;
  userId: string;
  title: string;
  context: string | null;
  href: string;
}): NotificationInsert {
  return {
    organization_id: input.organizationId,
    user_id: input.userId,
    kind: 'low_stock',
    title: input.title,
    context: input.context,
    href: input.href,
    collapse_key: 'low_stock',
  };
}

/**
 * A person's one review-queue notice. The words and link come from
 * `reviewQueueNoticeContent` (lib/notifications/review-notice.ts); the place is in
 * the words already, so there is no context line.
 */
export function reviewQueueNotification(input: {
  organizationId: string;
  userId: string;
  title: string;
  href: string;
}): NotificationInsert {
  return {
    organization_id: input.organizationId,
    user_id: input.userId,
    kind: 'needs_review',
    title: input.title,
    context: null,
    href: input.href,
    collapse_key: 'needs_review',
  };
}
