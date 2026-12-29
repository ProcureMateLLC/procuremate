// Pure deep-link builders for the dashboard "Facility / Room issues" cards. A
// named problem on Home should land the user on that exact item on the Buy board
// — never the generic board (the re-search dead-end). The dashboard rows and the
// Move tab's focus matching both derive from these helpers so the link shapes
// can never drift apart. Supabase-free and unit-tested.

/** A facility (buy) issue links to the Buy board pre-filtered by the item name. */
export function buyLinkFor(line: { productName: string }): string {
  return `/buy?q=${encodeURIComponent(line.productName)}`;
}

/**
 * Stable id for one rebalance card. A product can rebalance in two buildings at
 * once, so the building is part of the key — productKey alone is ambiguous.
 */
export function focusToken(line: { buildingId: string; productKey: string }): string {
  return `${line.buildingId}:${line.productKey}`;
}

/**
 * A room (move) issue links to the Move tab, scrolled to its card.
 *
 * Deliberately not exported: `moveTargetFor` below is the single entry point,
 * because a caller that skips it also skips the gated-session redirect and sends
 * that user to a board they can't open.
 */
function moveLinkFor(line: { buildingId: string; productKey: string }): string {
  return `/buy?tab=move&focus=${encodeURIComponent(focusToken(line))}`;
}

/**
 * Where "see the move" should actually send someone, given whether they have
 * the Restock board.
 *
 * The Move tab lives on the gated board, so for a withheld session the honest
 * destination is the room itself — same verdict, same transfer control, no
 * wall. Moving stock is the half of the product that still works when buying is
 * switched off, so this must never resolve to nothing: an item sitting in no
 * room (Unassigned) falls back to Inventory rather than `/locations/null`.
 *
 * Pure and here rather than inline in the page so the three branches are
 * reachable from a test — the page itself is a 30-dependency server component.
 */
export function moveTargetFor(opts: {
  restockEnabled: boolean;
  buildingId: string | null;
  productKey: string;
  roomId: string | null;
}): string {
  if (!opts.restockEnabled) return opts.roomId ? `/locations/${opts.roomId}` : '/inventory';
  if (!opts.buildingId) return '/buy?tab=move';
  return moveLinkFor({ buildingId: opts.buildingId, productKey: opts.productKey });
}

/**
 * Does a Move card match the `focus` token from the URL? Compares the whole
 * decoded composite (never splits on the colon, so it stays correct even if a
 * key itself contained one).
 */
export function matchesFocus(
  line: { buildingId: string; productKey: string },
  focus: string | null | undefined,
): boolean {
  if (!focus) return false;
  return focusToken(line) === focus;
}
