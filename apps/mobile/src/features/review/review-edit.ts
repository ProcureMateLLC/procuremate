import type {
  MobileReviewDecision,
  MobileReviewDirection,
  MobileReviewItem,
} from '@procuremate/shared-types';

export type ReviewEdit = Readonly<{
  itemId: string | null;
  quantity: number | null;
  direction: MobileReviewDirection | null;
}>;

/** All proposed lines travel in one decision; a partial click cannot drop siblings. */
export function buildReviewDecision(
  item: MobileReviewItem,
  edits: Readonly<Record<number, ReviewEdit>>,
): MobileReviewDecision | null {
  if (item.issues.length > 0 || item.changes.length === 0) return null;
  const lines = item.changes.map((change) => {
    const edit = edits[change.changeIndex];
    const itemId =
      edit?.itemId ??
      (change.needsItemChoice ? null : (change.inventoryItemId ?? change.suggestedItemId));
    const magnitude = edit ? edit.quantity : Math.abs(change.quantity);
    const direction = edit?.direction ?? change.direction;
    if (
      !itemId ||
      magnitude === null ||
      !Number.isInteger(magnitude) ||
      magnitude <= 0 ||
      magnitude > 1_000_000 ||
      direction === null
    )
      return null;
    return {
      source_index:
        !edit ||
        (!change.needsItemChoice &&
          edit.itemId === (change.inventoryItemId ?? change.suggestedItemId) &&
          direction === change.direction)
          ? change.changeIndex
          : null,
      inventory_item_id: itemId,
      quantity: edit ? (direction === 'remove' ? -magnitude : magnitude) : change.quantity,
      confidence: change.confidence,
      user_confirmed: true as const,
    };
  });
  if (lines.some((line) => line === null)) return null;
  const resolved = lines.filter((line) => line !== null);
  return item.source === 'inference_result'
    ? {
        action: 'approve_items',
        items: resolved.map(({ source_index, inventory_item_id, quantity }) => ({
          source_index,
          inventory_item_id,
          quantity,
        })),
      }
    : {
        action: 'approve',
        detections: resolved.map(({ inventory_item_id, quantity, confidence, user_confirmed }) => ({
          inventory_item_id,
          quantity,
          confidence,
          user_confirmed,
        })),
      };
}
