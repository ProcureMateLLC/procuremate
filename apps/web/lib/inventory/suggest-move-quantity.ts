/**
 * "You usually send 12" — the facility's own habit, remembered (PM-340).
 *
 * Par tells you how much a room should hold, but plenty of destinations have no par
 * at all — satellites especially, where nobody maintains one. What the facility DOES
 * have is a track record: soap has gone to Room 3 a dozen times, and it's nearly
 * always 12. That's a better default than 1, and it costs the user nothing to accept.
 *
 * Two deliberate choices:
 *
 *   - "Usually" is the MODE, not the mean or median. A median of [6, 12] is 9 — a
 *     quantity nobody has ever sent. People move stock in real units (a case, a box),
 *     so the amount that keeps recurring is the real habit; averaging invents a
 *     number and quietly launders the outliers into it.
 *   - Silence beats a bad guess. Defaults get rubber-stamped, so a wrong one writes
 *     itself into the counts without anyone deciding. With nothing to go on this
 *     returns null and the caller leaves the field alone.
 *
 * `basis` exists so the UI can only claim what's earned: 'usual' is a habit seen more
 * than once, 'last' is a single sighting. "You usually send 12" and "Last time you
 * sent 7" are different promises and must not be swapped.
 *
 * Pure + Supabase-free.
 */

/** One past transfer of a product into a room — a row of the facility's history. */
export interface PastTransfer {
  /** canonical_item_id, or a normalized name — matches ProductRoomRecord.productKey. */
  productKey: string;
  toRoomId: string;
  quantity: number;
  /** ISO timestamp of the move. */
  at: string;
}

export interface QuantitySuggestion {
  quantity: number;
  /** 'usual' = seen more than once. 'last' = a single sighting; don't overclaim. */
  basis: 'usual' | 'last';
  /** Recent transfers this was drawn from — lets a caller show its working. */
  samples: number;
}

/**
 * How far back a habit still counts, in days. Facilities change what they stock and
 * how much; a pattern from a year ago is history, not intent.
 */
export const RECENT_TRANSFER_WINDOW = 120;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Suggest how many to move, from what this facility has actually done before.
 *
 * Considers only real transfers of this product into this room inside the recent
 * window, because each destination has its own appetite — the closet takes 2, the
 * ward takes 12, and the same product means different things in each.
 *
 * Returns null when there's nothing recent to go on. Callers should leave their input
 * untouched in that case rather than substituting a guess of their own.
 */
export function suggestMoveQuantity(
  history: PastTransfer[],
  target: { productKey: string; toRoomId: string },
  opts: { now?: Date } = {},
): QuantitySuggestion | null {
  const now = opts.now ?? new Date();
  const cutoff = now.getTime() - RECENT_TRANSFER_WINDOW * DAY_MS;

  const relevant = history
    .filter(
      (h) =>
        h.productKey === target.productKey &&
        h.toRoomId === target.toRoomId &&
        // A zero or negative move isn't a habit — it's a correction or bad data.
        h.quantity > 0 &&
        Date.parse(h.at) >= cutoff,
    )
    // Newest first: recency breaks ties and provides the 'last' fallback.
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const mostRecent = relevant[0];
  if (!mostRecent) return null;

  // Tally each quantity. Insertion order is newest-first, so the first quantity to
  // reach a given count is the most recent one — which settles ties for free.
  const tally = new Map<number, number>();
  for (const h of relevant) tally.set(h.quantity, (tally.get(h.quantity) ?? 0) + 1);

  let best = mostRecent.quantity;
  let bestCount = 0;
  for (const [quantity, count] of tally) {
    if (count > bestCount) {
      best = quantity;
      bestCount = count;
    }
  }

  return bestCount > 1
    ? { quantity: best, basis: 'usual', samples: relevant.length }
    : { quantity: mostRecent.quantity, basis: 'last', samples: relevant.length };
}
