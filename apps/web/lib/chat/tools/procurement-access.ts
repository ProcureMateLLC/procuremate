import type { ActionDefinition } from '@/lib/chat/actions';
import type { WriteProposal } from '@/lib/chat/types';

/**
 * Procurement tools enforce the Restock rollout gate at proposal and confirmation time.
 * Inventory counts, internal moves, invoices and manual vendor records remain available.
 *
 * Exported so the registration guard in
 * lib/chat/tools/__tests__/procurement-access.test.ts can iterate the list itself
 * rather than a hand-copied duplicate of it: a name here that stops matching a
 * real tool gates nothing, silently, and only a test reading THIS array can see
 * that happen.
 */
export const PROCUREMENT_TOOLS: readonly string[] = [
  'item-intelligence',
  'should-i-buy',
  'reorder-plan',
  'list-active-recs',
  'savings-summary',
  'find-savings',
  'accept-rec',
  'snooze-rec',
  'unsnooze-rec',
  'dismiss-rec',
  'set-optimization-mode',
  // A registry action, not a bespoke tool — reached through
  // proposalRequiresProcurementAccess below. It mirrors POST
  // /api/recommendations/[id]/mark-purchased, which calls requireRestockAccess
  // (app/api/__tests__/restock-gate-wiring.test.ts holds it there), so the
  // tool has to be gated the same way or Argus would record a purchase for
  // someone the button refuses. The par-threshold actions beside it are NOT
  // listed: their routes carry no restock gate.
  'mark-rec-purchased',
  // A registry read, and mark-rec-purchased's ONLY grounding source. It serves
  // the rows of the Buy board's Orders tab — a page behind
  // restockAccessForSession — and the handheld's copy of the same list
  // (GET /api/mobile/actions) calls requireRestockAccess. A grounding read and
  // the action it grounds share one gate, exactly as list-active-recs and
  // accept-rec do; otherwise Argus would enumerate approved orders to someone it
  // then refuses to act for.
  'list-approved-orders',
  // The spending action. Its seam is the body of POST /api/ordering/orders,
  // which calls requireRestockAccess before anything else, so the card must
  // refuse exactly the people the cart's checkout refuses.
  'place-order',
];

export function requiresProcurementAccess(tool: string): boolean {
  return PROCUREMENT_TOOLS.includes(tool);
}

/**
 * The same question asked of a persisted proposal, where the tool name is not
 * always on the row.
 *
 * The turn loop gates on `call.name`, which is the tool name for every tool —
 * bespoke and registry alike. A confirm has only the stored proposal, and an
 * action envelope's `tool` is the literal string 'action' for all of them, with
 * the real identity on the registry entry its `kind` resolves to. Asking
 * `requiresProcurementAccess(proposal.tool)` therefore answered "no" for every
 * registry action no matter what it did, which would have made the chat confirm
 * the one seam looser than the HTTP route behind it the first time a
 * procurement action was registered. Resolve the entry's tool name instead, so
 * the two gates read the same name.
 */
export function proposalRequiresProcurementAccess(
  proposal: WriteProposal,
  action: ActionDefinition | undefined,
): boolean {
  const tool = proposal.tool === 'action' ? action?.tool.name : proposal.tool;
  return tool !== undefined && requiresProcurementAccess(tool);
}
