/**
 * What was recorded for a reading's item after the camera saw it, so a reviewer
 * never counts a put-away twice (WS1-T6). Pure: the read is
 * `since-reading-load.ts`.
 *
 * Since 20261018190000 a delivery, a purchase, a move, a return, kitchen use,
 * waste or a sample no longer makes a waiting camera reading unconfirmable
 * (`camera_attribution.stock_order_hold`): they add or remove stock without
 * counting it, so the camera's change still applies on top. That ends readings
 * stranded by unrelated stock, but a put-away the camera saw at 10:00 that was
 * also recorded as a delivery at 10:20 is now confirmable, and confirming both
 * adds the stock twice. Only the reviewer can tell, so the card lists those
 * entries and says to close it if they are the same stock.
 *
 * Since 20261023060000 an Undo is listed too: it reverses one change and counts
 * nothing, so it no longer supersedes a waiting reading either.
 *
 * Today only the phone shows it: its review loaders read the list
 * (`loadMobileReviewPage`, `loadMobileReviewItem`) and its card's question ends
 * "If this is the same stock, tap Dismiss." The web card's line, which would say
 * "choose Nothing changed", comes with the review panel work.
 *
 * Times are said relative to the reading ("20 min later"), never as a clock
 * time: these sentences are built on the server, which does not know the
 * facility's time zone.
 */

/**
 * The sources that commute with a waiting reading, exactly as
 * `stock_order_hold` lists them (20261018190000, kept by 20261023060000). A row
 * with a `transfer_id`, or an Undo (`undo_of_change_id`), commutes whatever its
 * source. A citation test holds this to the newest migration.
 */
export const COMMUTING_SOURCES: readonly string[] = [
  'purchased',
  'grant_funded',
  'vendor_delivery',
  'internal_transfer',
  'transfer',
  'customer_return',
  'return',
  'sample',
  'kitchen_use',
  'waste',
];

/** One `inventory_changes` row as the loader reads it. */
export interface SinceReadingRow {
  inventory_item_id: string;
  created_at: string;
  created_by: string | null;
  source: string | null;
  quantity_delta: number;
  transfer_id: string | null;
  undo_of_change_id: string | null;
}

/** One recorded change after a reading, ready for the card and the phone. */
export interface SinceReadingEntry {
  inventoryItemId: string;
  /** Signed: negative is stock leaving. */
  delta: number;
  source: string | null;
  transfer: boolean;
  /** Present, and true, for an Undo of an earlier change. */
  undo?: true;
  at: string;
  /** Who recorded it, when the reader may see their name. */
  actor: string | null;
}

/**
 * What was recorded since one reading: its first entries, oldest first, and
 * how many there are in all, so the card can say "+N more" without reading
 * them all.
 */
export interface SinceReading {
  entries: SinceReadingEntry[];
  total: number;
}

/** The lines a card shows at most; the rest are counted. */
export const SINCE_READING_MAX_LINES = 5;

/** True for a change that does not supersede a waiting reading (20261018190000; an Undo since 20261023060000). */
export function commutesWithReading(
  row: Pick<SinceReadingRow, 'source' | 'transfer_id'> & { undo_of_change_id?: string | null },
): boolean {
  return (
    row.transfer_id !== null ||
    (row.undo_of_change_id ?? null) !== null ||
    COMMUTING_SOURCES.includes(row.source ?? '')
  );
}

/** The earlier of the Helper's capture time and the cloud's receipt, as the database takes it. */
export function readingSeenAt(reading: {
  capturedAt: string | null;
  receivedAt: string | null;
}): number {
  const times = [reading.capturedAt, reading.receivedAt]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  return times.length > 0 ? Math.min(...times) : Number.NaN;
}

/**
 * The commuting changes to `itemIds` recorded after the reading was seen,
 * oldest first. Camera rows never reach here (the loader reads only rows with
 * no reading), and neither do counts or item creations: those supersede the
 * reading, which the card already says through its hold.
 */
export function sinceReadingEntries(
  rows: readonly SinceReadingRow[],
  reading: { capturedAt: string | null; receivedAt: string | null },
  itemIds: readonly string[],
  actorNames: ReadonlyMap<string, string> = new Map(),
): SinceReadingEntry[] {
  const seen = readingSeenAt(reading);
  if (!Number.isFinite(seen)) return [];
  const items = new Set(itemIds.map((id) => id.toLowerCase()));
  return rows
    .filter(
      (row) =>
        items.has(row.inventory_item_id.toLowerCase()) &&
        commutesWithReading(row) &&
        row.quantity_delta !== 0 &&
        Date.parse(row.created_at) > seen,
    )
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .map((row) => ({
      inventoryItemId: row.inventory_item_id.toLowerCase(),
      delta: row.quantity_delta,
      source: row.source,
      transfer: row.transfer_id !== null,
      ...(row.undo_of_change_id ? { undo: true as const } : {}),
      at: row.created_at,
      actor: row.created_by ? (actorNames.get(row.created_by) ?? null) : null,
    }));
}

function what(entry: SinceReadingEntry): string {
  if (entry.undo) return 'from an undo';
  if (entry.transfer || entry.source === 'internal_transfer' || entry.source === 'transfer') {
    return entry.delta < 0 ? 'moved to another room' : 'moved in from another room';
  }
  switch (entry.source) {
    case 'vendor_delivery':
      return 'delivered';
    case 'purchased':
    case 'grant_funded':
      return 'bought';
    case 'customer_return':
    case 'return':
      return 'returned';
    case 'kitchen_use':
      return 'used';
    case 'waste':
      return 'wasted';
    case 'sample':
      return 'used as a sample';
    default:
      return 'recorded';
  }
}

/** How long after the reading, in the plainest words that stay true. */
export function laterBy(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'moments later';
  if (minutes < 60) return `${minutes} min later`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h later`;
  return `${Math.floor(hours / 24)} days later`;
}

/**
 * The card's lines and the phone's sentence, or null when nothing was
 * recorded. `itemNames` names the item on each line only when the reading is
 * tied to more than one.
 */
export function describeSinceReading(
  since: SinceReading | null | undefined,
  reading: { capturedAt: string | null; receivedAt: string | null },
  itemNames: ReadonlyMap<string, string> = new Map(),
  // The phone closes a card with Dismiss; the web card says Nothing changed.
  closeAnswer = 'choose Nothing changed',
): { lines: string[]; sentence: string } | null {
  const entries = since?.entries ?? [];
  if (entries.length === 0) return null;
  const seen = readingSeenAt(reading);
  const several = new Set(entries.map((entry) => entry.inventoryItemId)).size > 1;
  const shown = entries.slice(0, SINCE_READING_MAX_LINES);
  const lines = shown.map((entry) => {
    const sign = entry.delta > 0 ? '+' : '−';
    const name = several ? itemNames.get(entry.inventoryItemId) : undefined;
    const when = Number.isFinite(seen) ? ` ${laterBy(Date.parse(entry.at) - seen)}` : '';
    const who = entry.actor ? ` by ${entry.actor}` : '';
    return `${name ? `${name}: ` : ''}${sign}${Math.abs(entry.delta)} ${what(entry)}${when}${who}`;
  });
  const more = Math.max(since?.total ?? 0, entries.length) - shown.length;
  if (more > 0) lines.push(`+${more} more`);
  return {
    lines,
    sentence: `Recorded since the camera saw this: ${lines.join('; ')}. If this is the same stock, ${closeAnswer}.`,
  };
}
