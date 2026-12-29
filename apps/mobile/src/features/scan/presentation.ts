import type {
  MobileItemCreateLine,
  MobileLocationsResponse,
  MobileScanAnalysis,
  MobileScanCommitLine,
  MobileScanItem,
} from '@procuremate/shared-types';

import type { CaptureQueueRecord } from '../../lib/offline/capture-queue';

/** A room a capture may be attributed to, flattened out of the building tree. */
export interface ScanRoomOption {
  id: string;
  name: string;
  buildingName: string;
}

/**
 * One provisional line the person holding the phone confirms before anything is
 * written. `quantity` stays null until they supply a number — the vision model
 * not knowing a count is a real answer, not a zero.
 */
export interface ScanReviewItem {
  key: string;
  name: string;
  quantity: number | null;
  unit: string;
  countConfidence: 'high' | 'low';
  suggestion: MobileScanItem['suggestion'];
  codes: string[];
}

/**
 * Rooms that can hold a capture. The reserved Unassigned room is excluded by
 * `canCapture` server-side, so a scan can never be filed against it.
 */
export function capturableRooms(locations: MobileLocationsResponse): ScanRoomOption[] {
  return locations.buildings.flatMap((building) =>
    building.rooms
      .filter((room) => room.canCapture)
      .map((room) => ({ id: room.id, name: room.name, buildingName: building.name })),
  );
}

export function toReviewItems(analysis: MobileScanAnalysis): ScanReviewItem[] {
  return analysis.items.map((item, index) => ({
    key: `${index}:${item.name}`,
    name: item.name,
    quantity: item.quantity,
    unit: item.unit,
    countConfidence: item.countConfidence,
    suggestion: item.suggestion,
    codes: item.codes,
  }));
}

/** How many lines still need a human-supplied count. */
export function unresolvedCount(items: readonly ScanReviewItem[]): number {
  return items.filter((item) => item.quantity === null).length;
}

/**
 * A line can be saved only when the person supplied a count AND the reading was
 * matched to stock that exists in the room being counted. The match is narrowed
 * to the room server-side, so a null suggestion here means "this product is not
 * tracked on this shelf" — the person adds it through the normal add flow rather
 * than the count silently landing on another room's row.
 */
export function isCommittable(item: ScanReviewItem): boolean {
  return item.quantity !== null && item.suggestion !== null;
}

// Server-side bounds on the codes a commit line may carry; anything past them
// is noise, and staying inside keeps the ride-along from ever 422ing a count.
const MAX_CODES_PER_LINE = 24;
const MAX_CODE_LENGTH = 64;

/** The confirmed lines, in the shape the commit endpoint takes. */
export function commitLines(items: readonly ScanReviewItem[]): MobileScanCommitLine[] {
  return items.flatMap((item) => {
    if (item.quantity === null || item.suggestion === null) return [];
    // Codes read off the label ride along so the server can silently attach
    // them to the confirmed product (PM-418); they never affect the count.
    const codes = item.codes
      .filter((code) => code.length > 0 && code.length <= MAX_CODE_LENGTH)
      .slice(0, MAX_CODES_PER_LINE);
    return [
      {
        inventory_item_id: item.suggestion.id,
        counted_quantity: item.quantity,
        ...(codes.length > 0 ? { codes } : {}),
      },
    ];
  });
}

/** Lines that were read but cannot be saved, so the UI can say why. */
export function unmatchedCount(items: readonly ScanReviewItem[]): number {
  return items.filter((item) => item.suggestion === null).length;
}

/**
 * Lines the photo read that are not yet stocked in this room AND that the
 * person gave a count to — the ones "add new to this room" creates. A count is
 * required for the same reason `commitLines` requires one: the person, not the
 * model, asserts the number that gets written. Zero is excluded because an
 * item that is not tracked here and not on the shelf is nothing to record.
 */
export function isAddable(item: ScanReviewItem): boolean {
  return item.suggestion === null && item.quantity !== null && item.quantity > 0;
}

export function addableLines(items: readonly ScanReviewItem[]): MobileItemCreateLine[] {
  return items.flatMap((item) =>
    isAddable(item) && item.quantity !== null
      ? [{ display_name: item.name, quantity: item.quantity }]
      : [],
  );
}

const CAPTURE_STATUS_LABELS: Readonly<Record<CaptureQueueRecord['status'], string>> = {
  pending: 'Waiting to send',
  uploading: 'Sending',
  retry_wait: 'Will retry',
  failed: 'Needs attention',
  uploaded_cleanup_pending: 'Sent',
  uploaded_pending_analysis: 'Sent — reading',
  cleanup_pending: 'Removing local photo',
};

export function captureStatusLabel(status: CaptureQueueRecord['status']): string {
  return CAPTURE_STATUS_LABELS[status];
}

/** A queued capture the person can act on themselves. */
export function isRetryableCapture(record: CaptureQueueRecord): boolean {
  return record.status === 'failed' || record.status === 'retry_wait';
}
