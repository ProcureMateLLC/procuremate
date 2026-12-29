/**
 * What one low-stock refresh writes. Pure + Supabase-free: `refreshLowStockNotice`
 * (write.ts) reads the rows and the saved state, then executes this plan.
 *
 * The Desktop app banners every unread row id it has not seen
 * (`apps/desktop/src/notification-feed.ts`), so a NEW unread id is what tells the
 * person. The limits are per product: each product banners, and emails, at most once
 * per UTC day and never twice within `LOW_STOCK_REPEAT_GAP_MS`, even across midnight.
 * The rule follows the set of short products:
 *   - a product goes short outside its limit → every row gets a new id, unread: a
 *     banner, even inside the review alert's quiet window, because a first shortage is
 *     the moment that matters;
 *   - a product goes short again inside its limit (it dipped, recovered and dipped) →
 *     the words change in place; rows that have to be created are written already
 *     read, so the cycle never banners twice. The next day it banners again, so a
 *     shortage that comes back the next morning is never hidden;
 *   - same set or smaller → the words and link are rewritten in place, read state kept;
 *   - nothing short → every row is deleted.
 * Email follows the same newly short products, under the same per-product limit.
 */
import { z } from 'zod';

/** The `org_settings` key that remembers what the last refresh saw. */
export const LOW_STOCK_STATE_KEY = 'notifications.low_stock';

/** One product never banners or emails twice within this, even across UTC midnight. */
export const LOW_STOCK_REPEAT_GAP_MS = 60 * 60_000;

export interface LowStockState {
  /** The short product keys the last refresh saw, sorted. */
  keys: string[];
  /**
   * Product key → when (ISO) its email last went out. Marks from today (UTC) or the
   * last `LOW_STOCK_REPEAT_GAP_MS` survive. A mark saved as a bare day reads as that
   * day's midnight.
   */
  emailed: Record<string, string>;
  /** Product key → when (ISO) its Desktop banner last went out; kept like `emailed`. */
  bannered: Record<string, string>;
}

const stateSchema = z.object({
  keys: z.array(z.string()),
  emailed: z.record(z.string(), z.string()),
  bannered: z.record(z.string(), z.string()).default({}),
});

/** A stored value that is missing or malformed reads as "no state yet". */
export function parseLowStockState(value: unknown): LowStockState | null {
  const parsed = stateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export interface ExistingLowStockRow {
  id: string;
  userId: string;
  createdAt: string;
}

export interface LowStockPlan {
  /** Product keys that are short now and were not at the last refresh. */
  newKeys: string[];
  /** Whether this refresh raises a Desktop banner: rows re-keyed, new rows unread. */
  banner: boolean;
  /** Rows to delete: nothing short, people no longer in the audience, duplicates. */
  remove: string[];
  /** A banner: these rows get a new id and go unread. */
  reissue: { id: string; userId: string }[];
  /** No banner: rewrite the words and link in place, read state kept. */
  update: { id: string; userId: string }[];
  /** People in the audience with no row yet; unread only when `banner`. */
  insert: string[];
  /** Newly short products not emailed yet today. */
  emailKeys: string[];
  nextState: LowStockState;
}

export function planLowStockNotice(input: {
  /** Sorted short product keys now; empty when nothing needs buying. */
  currentKeys: readonly string[];
  previous: LowStockState | null;
  existing: readonly ExistingLowStockRow[];
  /** Everyone who should hold the row. */
  audience: readonly string[];
  /** This refresh's clock, ISO. */
  now: string;
}): LowStockPlan {
  const today = input.now.slice(0, 10);
  const current = [...new Set(input.currentKeys)].sort();
  // First refresh after this shipped: people who already hold the old daily row were
  // told about today's shortage, so it is not news. With no rows it is.
  const previousKeys = new Set(input.previous?.keys ?? (input.existing.length > 0 ? current : []));
  const newKeys = current.filter((key) => !previousKeys.has(key));

  // A product's mark holds it back while it is from today or under the gap old.
  const nowMs = Date.parse(input.now);
  const holding = (marks: Record<string, string> | undefined) =>
    Object.fromEntries(
      Object.entries(marks ?? {}).filter(([, mark]) => {
        if (mark.slice(0, 10) === today) return true;
        const at = Date.parse(mark);
        return Number.isFinite(at) && nowMs - at < LOW_STOCK_REPEAT_GAP_MS;
      }),
    );
  const emailedHeld = holding(input.previous?.emailed);
  const emailKeys = newKeys.filter((key) => emailedHeld[key] === undefined);
  const banneredHeld = holding(input.previous?.bannered);
  const bannerKeys = newKeys.filter((key) => banneredHeld[key] === undefined);
  const banner = bannerKeys.length > 0;

  const nextState: LowStockState = {
    keys: current,
    emailed: { ...emailedHeld, ...Object.fromEntries(emailKeys.map((key) => [key, input.now])) },
    bannered: {
      ...banneredHeld,
      ...Object.fromEntries(bannerKeys.map((key) => [key, input.now])),
    },
  };

  if (current.length === 0) {
    return {
      newKeys,
      banner: false,
      remove: input.existing.map((row) => row.id),
      reissue: [],
      update: [],
      insert: [],
      emailKeys: [],
      nextState,
    };
  }

  const audience = new Set(input.audience);
  const newestByUser = new Map<string, ExistingLowStockRow>();
  const remove: string[] = [];
  const byNewest = [...input.existing].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id),
  );
  for (const row of byNewest) {
    if (!audience.has(row.userId) || newestByUser.has(row.userId)) remove.push(row.id);
    else newestByUser.set(row.userId, row);
  }
  const kept = [...newestByUser.values()].map((row) => ({ id: row.id, userId: row.userId }));
  return {
    newKeys,
    banner,
    remove,
    reissue: banner ? kept : [],
    update: banner ? [] : kept,
    insert: [...audience].filter((userId) => !newestByUser.has(userId)),
    emailKeys,
    nextState,
  };
}
