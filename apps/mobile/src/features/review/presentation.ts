import type {
  MobileReviewAddInput,
  MobileReviewAddOffer,
  MobileReviewAddResult,
  MobileReviewChange,
  MobileReviewDecision,
  MobileReviewItem,
  MobileReviewUnitSwitch,
} from '@procuremate/shared-types';

import { isApiProblem } from '../../lib/api/envelope';
import { parseQuantityInput } from '../../lib/forms/quantity';
import type { StatusKind } from '../../theme/tokens';

/**
 * Pure presentation + decision-body builders for the handheld Review screen.
 *
 * Nothing here decides anything: the server (`lib/mobile/review.ts`) already
 * produced `direction`, `needsItemChoice`, `suggestedItemId` and `changeIndex`,
 * and these builders only arrange them into the EXACT body
 * `lib/review/decide.ts` accepts. The phone never re-derives the rule
 * for which changes are confirmable; it reads the flags.
 */

/**
 * "+3 Gloves" / "2 Gloves taken" / "2 Gloves — taken or added?" — never a
 * signed raw number. The direction is the server's `direction` and nothing
 * else: it is derived from the sign for every photo-backed change already, and
 * a null means the record is ASKING which way the stock went (a text-v1
 * question keeps its magnitude positive), so reading the sign here would turn
 * that question into a confident "+2".
 */
export function changeLabel(change: MobileReviewChange): string {
  const magnitude = Math.abs(change.quantity);
  if (magnitude === 0) return `${change.itemName} — how many?`;
  if (change.direction === 'remove') return `${magnitude} ${change.itemName} taken`;
  if (change.direction === 'add') return `+${magnitude} ${change.itemName}`;
  return `${magnitude} ${change.itemName} — taken or added?`;
}

/**
 * A short pill for how sure the camera is. Zero is reserved: a text-v1
 * question carries no confidence at all, only a person's answer resolves it.
 */
export function confidenceLabel(confidence: number): { label: string; kind: StatusKind } {
  if (confidence <= 0) return { label: 'Needs your answer', kind: 'neutral' };
  if (confidence >= 0.9) return { label: 'Very sure', kind: 'healthy' };
  if (confidence >= 0.7) return { label: 'Fairly sure', kind: 'review' };
  return { label: 'Not sure', kind: 'low' };
}

/** What the card offers: only "nothing changed" once the record carries issues. */
export function reviewOffering(item: MobileReviewItem): 'issues' | 'changes' {
  return item.issues.length > 0 ? 'issues' : 'changes';
}

/** Nothing changed: close the whole record without touching a count. */
export function rejectBody(): MobileReviewDecision {
  return { action: 'reject' };
}

/**
 * The one 409 that means "done": the record was settled by someone else (or
 * an earlier copy of this same request). Every other conflict — the RPC
 * refusing a removal that exceeds the on-hand count, a room or camera that is
 * no longer available — leaves the record waiting, so it is a failure to show,
 * never a decision to hide.
 */
export function isAlreadyReviewed(problem: unknown): boolean {
  return (
    isApiProblem(problem) && problem.kind === 'conflict' && problem.code === 'already_reviewed'
  );
}

/*
 * The camera card's add and unit switch. The server decided what is offered and
 * what is asked (`MobileReviewExtras`, built by the web card's own rules); these
 * only word it, in the web card's words (`AddFromReadingForm` and
 * `UnitAdviceNote` in `apps/web/components/inventory/agent-detections-panel.tsx`),
 * and arrange the person's answer into the body the add route takes.
 */

/** What the person typed: the item's name and the count on the shelf. */
export type AddDraft = Readonly<{ name: string; count: string }>;

/** The longest name the add takes, and the most any count may be. */
const ADD_NAME_MAX = 200;
const ADD_COUNT_MAX = 1_000_000;

function draftCount(draft: AddDraft): number | null {
  const parsed = parseQuantityInput(draft.count);
  return parsed.ok && parsed.value <= ADD_COUNT_MAX ? parsed.value : null;
}

function roomLabel(roomName: string | null): string {
  return roomName?.trim() ? roomName.trim() : 'this room';
}

/** The camera's package for a count: one bottle, several (or no) bottles. */
export function addUnitWord(offer: MobileReviewAddOffer, count: number | null): string {
  return count === 1 ? offer.unitOne : offer.unitMany;
}

/** After a take the shelf was never counted, so only how many are left is asked. */
export function addCountQuestion(offer: MobileReviewAddOffer): string {
  return offer.ask === 'count_left' ? 'How many are left?' : 'How many are on the shelf now?';
}

export function addChangeLabel(offer: MobileReviewAddOffer): string {
  return offer.ask === 'count_left' ? 'Change name' : 'Change count or name';
}

/** A count nobody typed is named on the button that writes it. */
export function addActionLabel(
  offer: MobileReviewAddOffer,
  draft: AddDraft,
  roomName: string | null,
): string {
  const label = draft.name.trim() || offer.name;
  const count = draftCount(draft);
  return offer.ask === 'confirm_added' && count !== null && count > 0
    ? `Add ${count} × ${label} to ${roomLabel(roomName)}`
    : `Add ${label} to ${roomLabel(roomName)}`;
}

/** Where the count comes from; `editing` once the person opened the fields. */
export function addNote(offer: MobileReviewAddOffer, editing: boolean): string {
  if (offer.ask === 'confirm_added' && !editing && offer.shelfCount !== null) {
    const count = offer.shelfCount;
    return `The camera saw ${count} ${addUnitWord(offer, count)} go on the shelf, so its count starts at ${count}. If some were already there, change it.`;
  }
  if (offer.ask === 'count_left') {
    return 'Count what is left on the shelf. That number becomes its count.';
  }
  return 'Count what is on the shelf now. What the camera saw is already in that number, so it is not applied again.';
}

/**
 * The add's body, or null while the answer is incomplete. The camera's own count
 * says so (`count_from_camera`), so the server checks again that no other
 * reading waiting in the room may be more of the product.
 */
export function addBody(offer: MobileReviewAddOffer, draft: AddDraft): MobileReviewAddInput | null {
  const name = draft.name.trim();
  const count = draftCount(draft);
  if (name.length < 1 || name.length > ADD_NAME_MAX || count === null) return null;
  return {
    display_name: name,
    quantity_on_shelf: count,
    ...(offer.ask === 'confirm_added' && count === offer.shelfCount
      ? { count_from_camera: true }
      : {}),
  };
}

/** What the database now holds, said once the card is gone. */
export function addedNotice(
  result: Extract<MobileReviewAddResult, { outcome: 'added' }>,
  offer: MobileReviewAddOffer,
  roomName: string | null,
): string {
  const lead = result.replayed ? 'Already added' : `Added to ${roomLabel(roomName)}`;
  return `${lead}. ${result.quantityOnHand} ${addUnitWord(offer, result.quantityOnHand)} of ${result.displayName} on the shelf now.`;
}

/** The camera chose an item but counted another unit than the item's. */
export function unitSwitchQuestion(unitSwitch: MobileReviewUnitSwitch): string {
  const name = unitSwitch.itemName;
  if (unitSwitch.kind === 'counted_in_other_unit') {
    return `The camera thinks this is ${name}. It counted ${unitSwitch.packageMany}, but ${name} is counted in ${unitSwitch.unitMany}. If it is ${name}, enter the change in ${unitSwitch.unitMany}.`;
  }
  const onHand = unitSwitch.quantityOnHand;
  const reads =
    onHand === null
      ? ''
      : ` Your ${onHand} on hand would read ${onHand} ${onHand === 1 ? unitSwitch.packageOne : unitSwitch.packageMany}.`;
  return `The camera thinks this is ${name} and counted ${unitSwitch.packageMany}. Is one ${name} one ${unitSwitch.packageOne}?${reads}`;
}
