/**
 * The hub run — one list of what leaves this hub (PM-340).
 *
 * A hub holds the stock; satellites and sibling rooms need it. Two very different
 * signals say something should move, and this merges them into a single ordered list
 * so the person standing in the hub sees one job, not two:
 *
 *   - a REQUEST: someone at a satellite asked for something. The ask names its own
 *     destination and quantity, so the only open questions are whether the hub can
 *     cover it and whether a human says yes.
 *   - a PAR gap: the reorder engine already worked out that a sibling room in the
 *     hub's own building is short and the hub has the surplus to fix it.
 *
 * Par is not maintained at the satellites, so the engine is blind across buildings —
 * that gap is exactly what a request fills.
 *
 * This composes `decideAllReorders`; it never re-decides buy vs move. If the engine
 * says a building is net short (buy), nothing leaves the hub for it here.
 *
 * Pure + Supabase-free.
 */

import { decideAllReorders, type ProductRoomRecord } from '@/lib/inventory/reorder-engine';

/**
 * Where an ask has got to. Only the states that still hold hub stock appear here —
 * a denied, cancelled or received ask is over and has no claim on the shelf.
 */
export type RequestStatus = 'requested' | 'approved' | 'in_transit';

/** A satellite's ask, as stored. The destination is the requester's own room. */
export interface StockRequest {
  requestId: string;
  /** canonical_item_id, or — for a freeform / non-catalog ask (PM-366) — a synthetic
   * key that matches no hub stock, so the ask is never auto-covered. */
  productKey: string;
  productName: string;
  /** True when this is a freeform ask for a product the org doesn't yet track: it has
   * no canonical id, can't be sourced from hub stock, and the hub decides its fate. */
  isFreeform?: boolean;
  toRoomId: string;
  toRoomName: string;
  toBuildingId?: string;
  toBuildingName?: string;
  /** Building whose stock is authoritative for covering this request. */
  fulfillingLocationId?: string;
  /** What they asked for, before the hub's stock is taken into account. */
  quantity: number;
  requestedBy: string;
  /** ISO timestamp — the run goes out oldest first. */
  requestedAt: string;
  status: RequestStatus;
}

interface HubRunLineBase {
  productKey: string;
  productName: string;
  toRoomId: string;
  toRoomName: string;
  /** Units to send now. Zero on an ask the hub cannot cover in full. */
  quantity: number;
}

export type HubRunRequestLine = HubRunLineBase & {
  source: 'request';
  requestId: string;
  /** A freeform / non-catalog ask (PM-366) — surfaced so the approver sees it's a new
   * item to decide on, not a shelf move. Always un-coverable (no hub stock matches). */
  isFreeform?: boolean;
  /** The hub's inventory_items.id to transfer from, or null when the ask cannot be
   * covered — there is no transfer to execute. */
  fromItemId: string | null;
  toBuildingId?: string;
  toBuildingName?: string;
  /** What they actually asked for, whatever the hub can do about it. */
  requestedQuantity: number;
  /** What the hub can give this ask right now: on-hand, less stock already promised
   * to earlier asks. The row shows this, so it must not need looking up again. */
  hubAvailable: number;
  /** Units asked for that the hub cannot cover — 0 when it's fully covered. */
  shortfall: number;
  /** Whether a human can say yes to this. Cover it or buy it; never part-fill. */
  approvable: boolean;
  requestedBy: string;
  requestedAt: string;
};

type HubRunParLine = HubRunLineBase & {
  source: 'par';
  fromItemId: string;
};

type HubRunLine = HubRunRequestLine | HubRunParLine;

export interface HubRun {
  /** Requests first (oldest first), then the engine's par-gap moves. */
  lines: HubRunLine[];
  /** How many people are waiting on an answer. Par gaps are not people. */
  waiting: number;
}

/** One building's worth of asks, for a list grouped the way the work arrives. */
export interface HubRunGroup {
  /** Stable key for rendering — the building when known, else the room. */
  key: string;
  /** What to call this group: the building, or the room when there's no building. */
  label: string;
  toBuildingId?: string;
  toBuildingName?: string;
  lines: HubRunRequestLine[];
  /** People in this group waiting on an answer. */
  waiting: number;
  /** How many of them the hub can actually say yes to right now. */
  approvableCount: number;
  /** ISO timestamp of the longest wait in the group. */
  oldestRequestedAt: string;
}

const oldestFirst = (a: { requestedAt: string }, b: { requestedAt: string }) =>
  a.requestedAt.localeCompare(b.requestedAt);

/**
 * Build the run for one hub room.
 *
 * Requests are considered oldest first, drawing down a local tally of the hub's stock
 * so two asks for the same product can never both be promised it. An ask the hub
 * cannot cover is kept as a zero-quantity line rather than dropped — the hub still
 * needs to see that someone is waiting, and that line is what offers to buy instead.
 *
 * Stock already promised. Counts only settle when the satellite confirms arrival, so
 * on-hand still counts boxes that are approved, packed and physically gone. Those asks
 * are deducted before anything is offered; without that the hub cheerfully promises the
 * same box twice and the counts become fiction.
 *
 * This is a view, not a lock. It shows what could be said yes to right now; the RPC
 * that actually approves re-checks, because two people can be looking at once.
 *
 * Cover it or buy it. A part-filled ask leaves the rest as nobody's problem, so an ask
 * the hub cannot cover in full is not approvable at all — the row offers Buy instead.
 *
 * Sending against the hub's own par is deliberately allowed: the hub giving away its
 * last box is a human call, and once it does the engine will surface the buy on its
 * own. Capping here would hide the ask instead.
 */
export function buildHubRun({
  hubRoomId,
  requests,
  records,
}: {
  hubRoomId: string;
  requests: StockRequest[];
  records: ProductRoomRecord[];
}): HubRun {
  // What the hub holds, by product, and the item row to transfer out of.
  const hubStock = new Map<string, { itemId: string; remaining: number }>();
  for (const rec of records) {
    if (rec.roomId !== hubRoomId) continue;
    const existing = hubStock.get(rec.productKey);
    if (existing) existing.remaining += rec.onhand;
    else hubStock.set(rec.productKey, { itemId: rec.itemId, remaining: rec.onhand });
  }

  // Anything already answered yes is spoken for, whether or not it has left yet.
  for (const req of requests) {
    if (req.status === 'requested') continue;
    const stock = hubStock.get(req.productKey);
    if (stock) stock.remaining = Math.max(0, stock.remaining - req.quantity);
  }

  const requestLines: HubRunRequestLine[] = [];
  for (const req of [...requests].filter((r) => r.status === 'requested').sort(oldestFirst)) {
    const stock = hubStock.get(req.productKey);
    const available = Math.max(0, stock?.remaining ?? 0);
    const covered = available >= req.quantity;
    // Only a covered ask consumes stock — a short one is never part-filled, so it
    // leaves the shelf untouched for whoever asks next.
    if (covered && stock) stock.remaining -= req.quantity;
    requestLines.push({
      source: 'request',
      requestId: req.requestId,
      isFreeform: req.isFreeform,
      fromItemId: covered ? (stock?.itemId ?? null) : null,
      productKey: req.productKey,
      productName: req.productName,
      toRoomId: req.toRoomId,
      toRoomName: req.toRoomName,
      toBuildingId: req.toBuildingId,
      toBuildingName: req.toBuildingName,
      quantity: covered ? req.quantity : 0,
      requestedQuantity: req.quantity,
      hubAvailable: available,
      shortfall: Math.max(0, req.quantity - available),
      approvable: covered,
      requestedBy: req.requestedBy,
      requestedAt: req.requestedAt,
    });
  }

  // The engine's within-building moves, narrowed to the ones the hub gives.
  const parLines: HubRunLine[] = [];
  for (const { decision, productKey, productName } of decideAllReorders(records)) {
    if (decision.action !== 'move') continue;
    for (const move of decision.moves) {
      if (move.fromRoomId !== hubRoomId || !move.fromItemId) continue;
      parLines.push({
        source: 'par',
        fromItemId: move.fromItemId,
        productKey,
        productName,
        toRoomId: move.toRoomId,
        toRoomName: move.toRoomName,
        quantity: move.quantity,
      });
    }
  }

  return { lines: [...requestLines, ...parLines], waiting: requestLines.length };
}

/**
 * Group a run's asks by the building doing the asking.
 *
 * This is how the work actually arrives — one satellite pings you with four things,
 * not four satellites with one each — so clearing a building at a time matches the job.
 *
 * Groups lead with the longest wait, because the person who has waited longest is the
 * one being let down. Par gaps are left out: a shelf is not a person waiting.
 */
export function groupHubRunByAsker(run: HubRun): HubRunGroup[] {
  const groups = new Map<string, HubRunGroup>();

  for (const line of run.lines) {
    if (line.source !== 'request') continue;
    const key = line.toBuildingId ?? line.toRoomId;
    const existing = groups.get(key);
    if (existing) {
      existing.lines.push(line);
      existing.waiting += 1;
      if (line.approvable) existing.approvableCount += 1;
      if (line.requestedAt < existing.oldestRequestedAt) {
        existing.oldestRequestedAt = line.requestedAt;
      }
      continue;
    }
    groups.set(key, {
      key,
      label: line.toBuildingName ?? line.toRoomName,
      toBuildingId: line.toBuildingId,
      toBuildingName: line.toBuildingName,
      lines: [line],
      waiting: 1,
      approvableCount: line.approvable ? 1 : 0,
      oldestRequestedAt: line.requestedAt,
    });
  }

  return [...groups.values()].sort((a, b) =>
    a.oldestRequestedAt.localeCompare(b.oldestRequestedAt),
  );
}
