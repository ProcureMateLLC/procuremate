/**
 * What the bell shows (PM-340 and everything else that used to only reach email).
 *
 * Until now the only way to learn something happened here was a once-a-day
 * digest to admins, or opening the app and noticing. That is fine for a number
 * and useless for a person: someone at a satellite is stuck until the hub
 * answers, and nobody should find that out tomorrow morning.
 *
 * Three rules this layer exists to enforce:
 *
 *   - **Every notice has a next action.** `href` is required, not optional. A
 *     notice you cannot act on is noise, and noise costs us the next one that
 *     matters.
 *   - **Name the person.** "Alex asked for gloves" beats "1 pending request".
 *     You are helping someone, not clearing a queue.
 *   - **Never rearrange under the reader.** Read/unread is a style, not a sort.
 *
 * Pure + Supabase-free.
 */

import type { MobileNotificationKind } from '@procuremate/shared-types';

export type NotificationKind = MobileNotificationKind;

export interface FeedItem {
  id: string;
  kind: NotificationKind;
  /** What happened, in plain words, naming the person when there is one. */
  title: string;
  /** Where it happened — the building or room. */
  context?: string;
  /** The next action. Required: a notice with nowhere to go is noise. */
  href: string;
  createdAt: string;
  /** null = nobody has looked at it yet. Per-user, not per-org. */
  readAt: string | null;
  /**
   * Groups siblings that fold into one line — same kind, same place. Leave it
   * unset for anything that should always stand on its own.
   */
  collapseKey?: string;
}

type FeedRow =
  | { type: 'item'; item: FeedItem }
  | { type: 'more'; collapseKey: string; count: number; href: string };

/** How many of one kind, from one place, before the rest fold into a line. */
export const PER_SOURCE_LIMIT = 3;

/** How many rows the panel will show. Beyond this it stops being readable. */
const DEFAULT_MAX = 20;

export interface Feed {
  rows: FeedRow[];
  /**
   * Unread across the WHOLE feed, not just what fits. The badge must not lie
   * because the panel is capped.
   */
  unread: number;
}

export function unreadCount(items: FeedItem[]): number {
  return items.filter((i) => i.readAt === null).length;
}

/**
 * Build the panel: newest first, a pile from one place folded into a line, and
 * a cap so it stays readable.
 *
 * Folding keeps the newest few of a group and replaces the tail with one row
 * that goes where the group goes. Six asks from one building are one job, not
 * six notices — but the first few still name their person, because that is the
 * part worth reading.
 */
export function buildNotificationFeed(
  items: FeedItem[],
  opts: { now?: Date; max?: number } = {},
): Feed {
  const max = opts.max ?? DEFAULT_MAX;

  const totals = new Map<string, number>();
  for (const i of items) {
    if (!i.collapseKey) continue;
    totals.set(i.collapseKey, (totals.get(i.collapseKey) ?? 0) + 1);
  }

  const newestFirst = [...items].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const seen = new Map<string, number>();
  const rows: FeedRow[] = [];

  for (const item of newestFirst) {
    if (rows.length >= max) break;

    // No key means it always stands on its own.
    if (!item.collapseKey) {
      rows.push({ type: 'item', item });
      continue;
    }

    const soFar = (seen.get(item.collapseKey) ?? 0) + 1;
    seen.set(item.collapseKey, soFar);

    if (soFar <= PER_SOURCE_LIMIT) {
      rows.push({ type: 'item', item });
      continue;
    }

    // The first one over the line becomes the fold; the rest are already in it.
    if (soFar === PER_SOURCE_LIMIT + 1) {
      const total = totals.get(item.collapseKey) ?? soFar;
      rows.push({
        type: 'more',
        collapseKey: item.collapseKey,
        count: total - PER_SOURCE_LIMIT,
        href: item.href,
      });
    }
  }

  return { rows: rows.slice(0, max), unread: unreadCount(items) };
}
