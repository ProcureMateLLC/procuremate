export interface InferenceReviewGuidance {
  message: string;
  action: string;
  href: '/camera' | '/inventory';
  blocksApproval: boolean;
}

/**
 * The one sentence a reviewer reads before confirming a camera reading (PM-601).
 * The camera can be wrong about how many packages moved, not only which item,
 * so the count is checked at the shelf; the condition stays so nobody guesses.
 * The web shows it beside the one-tap confirm; the phone and Argus receive it
 * as the action of every confirmable reason, through the existing question.
 */
export const CHECK_COUNT_BEFORE_CONFIRMING =
  'Check the shelf and how many packages moved. Confirm only if you know what happened.';

/**
 * An approval refused because the room holds fewer than the removal takes.
 * `lib/review/decide.ts` restates the database's refusal in these words for
 * the web and the phone; the web card matches them exactly to link the item
 * whose count needs a new count, so the two must stay this one string. A new
 * count makes the reading stale under the ordering rule, so it is closed
 * afterwards rather than confirmed again (20261018190000).
 * `POST /api/inference-results/[id]/count` does both in one step: on the web the
 * item page's "Count may be off" flag offers it as Count now (PM-621,
 * `components/inventory/count-now-form.tsx`). This sentence stays as it is
 * because the phone shows it too, and counting then Nothing changed is right there.
 */
export const REMOVAL_EXCEEDS_STOCK =
  'The room’s count is lower than what was taken. Count the item now, then choose Nothing changed.';

/**
 * A reading refused after a later count or manual adjustment of its item
 * (`camera_review_holds` `superseded`). An adjustment does not prove that the
 * newer count already includes the movement; the reviewer checks the count.
 */
export const SUPERSEDED_BY_COUNT =
  'This item’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count this item now.';

/**
 * A reading held behind an earlier reading of the same item
 * (`camera_review_holds` `earlier_waiting`): the database takes one item's
 * readings in the order the camera saw them.
 */
function earlierReadingFirst(itemName: string): string {
  return `An earlier reading of ${itemName} is waiting. Answer that one first.`;
}

export const EARLIER_READING_FIRST = earlierReadingFirst('this item');

/** Item-specific ordering guidance shared by the web, phone and Argus. */
export function holdSentence(kind: 'superseded' | 'earlier_waiting', itemName: string): string {
  return kind === 'superseded'
    ? `${itemName}’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count ${itemName} now.`
    : earlierReadingFirst(itemName);
}

/**
 * A reading the camera saw before the room's last starting count. The count
 * already includes it, so the approval trigger refuses it
 * (`conflict: movement predates starting stock`); the card says so before the
 * tap, and `lib/review/decide.ts` restates the refusal in these same words.
 */
export const PREDATES_STARTING_STOCK =
  'This happened before the shelf was last counted, so that count already includes it. Say nothing changed to close it.';

/** Shown on the web when a reading has neither a picture nor stored local pairs. */
export const NO_REVIEW_PICTURES =
  'No review pictures are available. Check the shelf before confirming an inventory change.';

const cameraSetup = (message: string): InferenceReviewGuidance => ({
  message,
  action: 'Check camera setup',
  href: '/camera',
  blocksApproval: true,
});
const checkStock = (message: string): InferenceReviewGuidance => ({
  message,
  action: 'Check the current stock',
  href: '/inventory',
  blocksApproval: true,
});
const identify = (message: string): InferenceReviewGuidance => ({
  message,
  action: CHECK_COUNT_BEFORE_CONFIRMING,
  href: '/inventory',
  blocksApproval: false,
});

const reasons: Readonly<Record<string, InferenceReviewGuidance>> = {
  stock_count_unobserved: identify(
    'The camera saw the movement but could not count the whole shelf before and after it.',
  ),
  // Stamped when the reading arrived and never cleared, so it says what was
  // true then. Whether an earlier reading still holds this one is the
  // `earlier_waiting` hold's sentence, read fresh for every card.
  earlier_movement_unresolved: identify(
    'When the camera saw this, an earlier reading of this item was still waiting.',
  ),
  // Both are answerable by a person since 20261018190000: a delivery or a move
  // no longer supersedes a reading, and a person's confirm applies the movement
  // to the room's count. A reading still superseded by a count carries a
  // `superseded` hold, and the database refuses it.
  stock_changed_after_observation: identify(
    'Stock changed after the camera saw this. Check the current count before you confirm it.',
  ),
  quantity_state_conflict: identify(
    'The camera’s shelf count differs from the room’s count. Check the shelf before you confirm this movement.',
  ),
  // 20261023193000: a drift write that may be stock a person already recorded.
  possible_recorded_duplicate: identify(
    'Stock of this item was recorded by hand (a delivery, move, use or undo) since the camera last changed it. If that already covers this change, choose Nothing changed.',
  ),
  semantic_policy_not_accepted: identify(
    'This camera reading is waiting for a person to confirm what was taken or added.',
  ),
  // The starting count is taken from the camera's page, not the item list.
  starting_stock_unknown: {
    message:
      'The starting count is unknown. Count what is on the shelf now before resuming automatic tracking.',
    action: 'Count the shelf',
    href: '/camera',
    blocksApproval: true,
  },
  multiple_camera_coverage: cameraSetup(
    'More than one camera watches this room. Coverage must be verified so the same action cannot change stock twice.',
  ),
  camera_attribution_disabled: cameraSetup(
    'Shared camera counting is not enabled for this setup yet. Counts were not changed.',
  ),
  camera_observer_only: cameraSetup(
    'This view supports another camera’s observation. It cannot change stock on its own.',
  ),
  semantic_evidence_invalid: cameraSetup(
    'The camera did not provide enough reliable information to change stock.',
  ),
  product_identity_ambiguous: identify(
    'More than one product could match. Verify the exact product and variant before confirming.',
  ),
  product_identity_unreviewed: identify(
    'This product is not established in this room. Verify its name, size and counting unit before adding it to inventory or selecting an existing item.',
  ),
  product_size_unreadable: identify(
    'The camera could not read the package size. Verify the exact variant and unit before confirming.',
  ),
  package_unit_incompatible: checkStock(
    'The observed package does not match this item’s counting unit. Check the item and its unit before correcting stock.',
  ),
  quantity_out_of_range: checkStock(
    'The observed quantity conflicts with the recorded stock. Check the current count before correcting it.',
  ),
};

/**
 * Why the camera's room-list choice could not be written (the gate's
 * `catalog_suggestion.reason`, 20261012180000). With autonomous mode on this is
 * the reason the reading waits; with it off it is still true, and says more than
 * "waiting for a person".
 */
const catalogReasons: Readonly<Record<string, string>> = {
  unit_mismatch: 'The camera saw a package that doesn’t match the unit this item is counted in.',
  out_of_range: 'The camera saw more taken than the room’s count holds.',
  duplicate_active_row:
    'This product is on the room’s list more than once, so the camera can’t tell which one changed.',
  no_canonical: 'The item the camera chose has no product record.',
  not_in_catalog: 'The room’s list changed after the camera saw this.',
  snapshot_changed_or_truncated: 'The room’s list changed after the camera saw this.',
  row_removed_or_other_room: 'The item the camera chose is no longer on this room’s list.',
};

function catalogGuidance(summary: Record<string, unknown>): InferenceReviewGuidance | null {
  const suggestion = summary.catalog_suggestion;
  const selection = summary.catalog_selection;
  const reason =
    suggestion && typeof suggestion === 'object' && !Array.isArray(suggestion)
      ? (suggestion as Record<string, unknown>).reason
      : undefined;
  if (typeof reason !== 'string') return null;
  if (reason === 'not_matched') {
    const status =
      selection && typeof selection === 'object' && !Array.isArray(selection)
        ? (selection as Record<string, unknown>).status
        : undefined;
    if (status === 'not_on_list') {
      return identify('This product isn’t on the room’s list. Add it, or choose the item it is.');
    }
    if (status === 'uncertain') return identify('The camera wasn’t sure which product this was.');
    return null;
  }
  return Object.hasOwn(catalogReasons, reason) ? identify(catalogReasons[reason]!) : null;
}

/** Only known copy reaches the UI; unknown reason strings may contain private data. */
export function inferenceReviewGuidance(summary: unknown): InferenceReviewGuidance | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const record = summary as Record<string, unknown>;
  const value = record.review_reason;
  if (value === undefined || value === null || value === '' || value === 'action_unknown')
    return null;
  if (value === 'semantic_policy_not_accepted') {
    const catalog = catalogGuidance(record);
    if (catalog) return catalog;
  }
  return typeof value === 'string' && Object.hasOwn(reasons, value)
    ? reasons[value]!
    : cameraSetup('This observation needs a camera setup check before it can change stock.');
}
