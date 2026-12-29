import { commitLines, type ScanReviewItem } from '../scan/presentation';
import type { RecountLine } from './room-lines';

export type CapturePrefill = Readonly<{
  /** Counted quantity per inventory item id, for the lines the camera matched here. */
  counts: Readonly<Record<string, number>>;
  /** Lines the camera read that are not on this room's list — ignored, and said so. */
  ignored: number;
}>;

/**
 * What a shelf photo can fill in on a room count. The matching is the scan
 * screen's own (`commitLines`: a line needs a count AND a suggestion, and the
 * suggestion is already narrowed to the room server-side); this only keeps
 * the lines that are on the list being counted. A matched line the camera
 * could not count is left as it was — it is on the list, just not prefilled.
 */
export function prefillFromCapture(
  lines: readonly RecountLine[],
  items: readonly ScanReviewItem[],
): CapturePrefill {
  const here = new Set(lines.map((line) => line.id));
  const counts: Record<string, number> = {};
  for (const line of commitLines(items)) {
    if (here.has(line.inventory_item_id)) counts[line.inventory_item_id] = line.counted_quantity;
  }
  const ignored = items.filter(
    (item) => item.suggestion === null || !here.has(item.suggestion.id),
  ).length;
  return { counts, ignored };
}

/** One line, or nothing to say. */
export function ignoredCaptureNote(ignored: number): string | null {
  if (ignored <= 0) return null;
  return ignored === 1
    ? "1 item the camera saw is not in this room's list."
    : `${ignored} items the camera saw are not in this room's list.`;
}
