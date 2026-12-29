/**
 * Pure mapper: what a camera review card offers beyond confirm / name the item /
 * nothing changed, in the handheld's `MobileReviewExtras` contract
 * (`packages/shared-types/src/mobile.ts`). The IO is `review-extras-load.ts`.
 *
 * Nothing is decided here. The add offer is the web card's own
 * `addFromReadingOffer`, the unit switch its `unitAdvice` and the question its
 * `notOnListQuestion`, over the same review and room items the web card reads,
 * so the phone and the web ask the same thing of the same reading. A separate
 * payload because installed builds parse `MobileReviewItem` with `.strict()`
 * schemas (CLAUDE.md, PM-537): no field is ever added to it.
 */

import type {
  MobileReviewAddResult,
  MobileReviewExtras,
  MobileReviewUnitSwitch,
} from '@procuremate/shared-types';
import {
  addFromReadingOffer,
  addedSinceQuestion,
  notOnListQuestion,
  unitAdvice,
  type CardItem,
  type PendingInferenceReview,
} from '@/lib/inventory/pending-inference';
import { pluralizeUnit } from '@/lib/inventory/units';
import type { AddToRoomResult } from '@/lib/review/add-to-room-command';

function unitSwitchOf(review: PendingInferenceReview, items: readonly CardItem[]) {
  const advice = unitAdvice(review, items);
  if (!advice) return null;
  const { item, packageType } = advice;
  const unitSwitch: MobileReviewUnitSwitch =
    advice.kind === 'count_in_package'
      ? {
          kind: 'count_in_package',
          itemId: item.id,
          itemName: item.name,
          packageType,
          packageOne: pluralizeUnit(packageType, 1),
          packageMany: pluralizeUnit(packageType, 2),
          quantityOnHand: item.quantityOnHand ?? null,
        }
      : {
          kind: 'counted_in_other_unit',
          itemId: item.id,
          itemName: item.name,
          packageMany: pluralizeUnit(packageType, 2),
          unitMany: pluralizeUnit(advice.unit, 2),
        };
  return unitSwitch;
}

/**
 * The extras for one waiting reading. `items` are the live items of the
 * reading's room as the web review page reads them (`reviewCardItemOf`), and
 * `review` must carry `sameProductPending` from the room's waiting readings, or
 * the one tap is held back. The question is the web card's own for a product
 * the camera said is not on the list, and only where no item is tied to the
 * reading (the web asks it only when it has nothing to confirm).
 */
export function buildMobileReviewExtras(
  review: PendingInferenceReview,
  items: readonly CardItem[],
): MobileReviewExtras {
  const offer = addFromReadingOffer(review, items);
  const tied = review.deltas.some(
    (delta) => (delta.inventoryItemId ?? delta.suggestedInventoryItemId) !== null,
  );
  return {
    question: tied
      ? null
      : (addedSinceQuestion(review, offer, 'tap Dismiss') ?? notOnListQuestion(review)),
    add: offer
      ? {
          name: offer.name,
          packageType: offer.packageType,
          unitOne: pluralizeUnit(offer.packageType, 1),
          unitMany: pluralizeUnit(offer.packageType, 2),
          primary: offer.primary,
          ask: offer.ask,
          shelfCount: offer.shelfCount,
        }
      : null,
    unitSwitch: unitSwitchOf(review, items),
  };
}

/** The add's answer in the handheld's shape; the counts are what the database holds. */
export function toMobileAddResult(result: AddToRoomResult): MobileReviewAddResult {
  return result.outcome === 'added'
    ? {
        outcome: 'added',
        inventoryItemId: result.inventory_item_id,
        displayName: result.display_name,
        quantityOnHand: result.quantity_on_hand,
        replayed: result.replayed,
      }
    : {
        outcome: 'already_on_list',
        inventoryItemId: result.inventory_item_id,
        displayName: result.display_name,
        addedAfterReading: result.added_after_reading,
        message: result.message,
      };
}
