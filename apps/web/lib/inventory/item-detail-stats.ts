/**
 * Pure helpers for the item detail page's stat cards (PM-258). Supabase-free:
 * the page passes the change rows it already loaded.
 */
import { formatDistance } from 'date-fns';

/**
 * Sources that represent actually acquiring stock. A transfer INTO a room, a
 * manual recount, or a camera correction is not a purchase — showing one as
 * "Last bought" was the founder-flagged bug ("this week · 1 unit · transfer").
 * The page queries the newest acquisition directly with this filter.
 */
export const ACQUISITION_SOURCES = ['purchased', 'vendor_delivery', 'grant_funded'] as const;

export interface ChangeRow {
  quantity_delta: number;
  created_at: string | null;
  source?: string | null;
}

const CHANGE_SOURCE_LABELS: Record<string, string> = {
  manual: 'manual adjustment',
  camera: 'camera',
  purchased: 'purchase',
  grant_funded: 'grant',
  vendor_delivery: 'delivery',
  internal_transfer: 'transfer',
  transfer: 'transfer',
  customer_return: 'return',
  return: 'return',
  sample: 'sample',
  kitchen_use: 'kitchen use',
  waste: 'waste',
  unknown: 'unknown source',
};

export function humanizeChangeSource(source: string): string {
  return CHANGE_SOURCE_LABELS[source] ?? source.replace(/_/g, ' ');
}

/**
 * The line under the item's count: what changed it last, read from the ledger.
 * It used to come from the item's legacy camera zone, so every item without one
 * read "Updated manually", even right after a camera change. The page passes
 * the newest change row, queried directly, never the tail of a capped list.
 */
export function lastChangeLine(change: ChangeRow | null, now: Date): string {
  if (!change?.created_at) return 'No changes recorded yet';
  const when = formatDistance(new Date(change.created_at), now, { addSuffix: true });
  return `Last change: ${humanizeChangeSource(change.source ?? 'unknown')} · ${when}`;
}

export type UsageTrend = 'up' | 'down' | 'steady';

/**
 * Consumption trend over the last 30 days: the most recent 14 days vs the 14
 * days before them. Returns null when there is no baseline to compare against
 * (no prior-window usage), so the UI never claims "steady" from thin air —
 * the old card hardcoded "Steady this month" whenever any usage existed.
 */
export function computeUsageTrend(changes: ChangeRow[], now: Date): UsageTrend | null {
  const nowMs = now.getTime();
  const d14 = 14 * 86_400_000;
  let recent = 0;
  let prior = 0;
  for (const c of changes) {
    if (c.quantity_delta >= 0 || !c.created_at) continue;
    const age = nowMs - new Date(c.created_at).getTime();
    if (age < 0) continue;
    if (age <= d14) recent += -c.quantity_delta;
    else if (age <= 2 * d14) prior += -c.quantity_delta;
  }
  if (prior === 0) return null;
  const ratio = recent / prior;
  if (ratio > 1.25) return 'up';
  if (ratio < 0.75) return 'down';
  return 'steady';
}
