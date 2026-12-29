/**
 * IO half of `since-reading.ts`: the commuting changes recorded for each
 * review card's items after its reading was seen, plus the names of the people
 * who recorded them.
 *
 * One bounded query per card, from that card's own reading time: its first
 * few changes and an exact count of the rest. A shared budget across a page
 * would let one old, busy reading crowd out a newer card's only delivery, which
 * is the very double count this list exists to prevent.
 *
 * Only the handheld's review loaders call this (`lib/review/load.ts`), because
 * only the phone shows the list today. The web card's line follows with the
 * review panel rework; until then the web queue, Argus and the phone's card
 * extras pay nothing for it.
 *
 * Never throws. The list is advisory, like the holds read: a card whose read
 * fails shows no list, and the database stays the authority on whether a
 * reading can still be confirmed.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { loadActorNames } from '@/lib/inventory/actor-names';
import type { PendingInferenceReview } from '@/lib/inventory/pending-inference';
import { logger } from '@/lib/logger';
import {
  COMMUTING_SOURCES,
  readingSeenAt,
  SINCE_READING_MAX_LINES,
  sinceReadingEntries,
  type SinceReading,
  type SinceReadingRow,
} from '@/lib/review/since-reading';

interface Sb {
  from: SupabaseClient['from'];
}

/** The room items a card would change: the same ones its holds and targets name. */
export function sinceReadingItemIds(review: PendingInferenceReview): string[] {
  return [
    ...new Set(
      [
        ...review.deltas.map((delta) => delta.inventoryItemId ?? delta.suggestedInventoryItemId),
        review.catalogChoiceId,
      ]
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .map((id) => id.toLowerCase()),
    ),
  ];
}

/** The card with its list, when one was read; otherwise the card as it was. */
export function withSinceReading(
  review: PendingInferenceReview,
  byReading: ReadonlyMap<string, SinceReading>,
): PendingInferenceReview {
  const since = byReading.get(review.resultId);
  return since && since.entries.length > 0 ? { ...review, sinceReading: since } : review;
}

interface CardRead {
  review: PendingInferenceReview;
  itemIds: string[];
  rows: SinceReadingRow[];
  total: number;
}

/** One card's first changes since its reading, and how many there are in all. */
async function readCard(
  sb: Sb,
  organizationId: string,
  review: PendingInferenceReview,
  itemIds: string[],
  seen: number,
): Promise<CardRead | null> {
  try {
    const { data, error, count } = await sb
      .from('inventory_changes')
      .select(
        'inventory_item_id, created_at, created_by, source, quantity_delta, transfer_id, undo_of_change_id',
        { count: 'exact' },
      )
      .eq('organization_id', organizationId)
      .in('inventory_item_id', itemIds)
      .is('inference_result_id', null)
      .or(
        `transfer_id.not.is.null,undo_of_change_id.not.is.null,source.in.(${COMMUTING_SOURCES.join(',')})`,
      )
      .neq('quantity_delta', 0)
      .gt('created_at', new Date(seen).toISOString())
      .order('created_at', { ascending: true })
      .limit(SINCE_READING_MAX_LINES);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as SinceReadingRow[];
    return { review, itemIds, rows, total: count ?? rows.length };
  } catch (error) {
    logger.warn('since-reading changes unread; this card shows no list', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      resultId: review.resultId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Changes recorded since each reading, by reading id. Readings with nothing
 * recorded are absent. Only rows with no camera reading are read (a camera row
 * keeps its own ordering rule), and only the commuting changes: counts and item
 * creations supersede a reading, which its hold already says, while an Undo
 * (since 20261023060000) does not, so it is read with the moves and deliveries.
 */
export async function loadSinceReading(
  sb: Sb,
  organizationId: string,
  reviews: readonly PendingInferenceReview[],
): Promise<Map<string, SinceReading>> {
  const cards = await Promise.all(
    reviews.map((review) => {
      const itemIds = sinceReadingItemIds(review);
      const seen = readingSeenAt({ capturedAt: review.capturedAt, receivedAt: review.receivedAt });
      return itemIds.length > 0 && Number.isFinite(seen)
        ? readCard(sb, organizationId, review, itemIds, seen)
        : Promise.resolve(null);
    }),
  );
  const read = cards.filter((card): card is CardRead => card !== null && card.rows.length > 0);
  if (read.length === 0) return new Map();
  const actorNames = await loadActorNames(
    sb,
    organizationId,
    read.flatMap((card) => card.rows.map((row) => row.created_by)),
  ).catch((nameError: unknown) => {
    // Names are a courtesy: the list stands without them.
    logger.warn('since-reading actor names unread; listing without names', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      error: nameError instanceof Error ? nameError.message : String(nameError),
    });
    return new Map<string, string>();
  });
  const byReading = new Map<string, SinceReading>();
  for (const { review, itemIds, rows, total } of read) {
    const entries = sinceReadingEntries(
      rows,
      { capturedAt: review.capturedAt, receivedAt: review.receivedAt },
      itemIds,
      actorNames,
    );
    if (entries.length > 0) {
      byReading.set(review.resultId, { entries, total: Math.max(total, entries.length) });
    }
  }
  return byReading;
}
