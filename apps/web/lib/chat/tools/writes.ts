// WRITE tools — proposal builders (this file's top half) and confirm
// dispatchers (bottom half). Build functions resolve human labels via the
// supabase client but DO NOT mutate state. Confirm functions call gated RPCs.
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { ToolResult, ToolWriteResult, WriteProposal } from '../types';
import { ToolError } from '../sanitize';
import {
  applyInventoryChange,
  createInventoryItem,
  softRemoveInventoryItem,
  snoozeRecommendation,
  unsnoozeRecommendation,
  setOrgSetting,
  confirmInvoiceParse,
  updateInventoryMetadata,
} from '@/lib/inventory/writes';
import { loadCanonicalCatalog } from '@/lib/inventory/canonical-catalog-load';
import { resolveCanonicalByIdentifier, type IdentifierKind } from '@/lib/inventory/match-canonical';
import { resolveOrCreateCanonical } from '@/lib/inventory/resolve-canonical';
import {
  acceptRecommendation,
  dismissRecommendation,
  RecommendationCommandError,
} from '@/lib/recommendations/commands';
import { unitPriceFromParsedLines } from '@/lib/inventory/ingest-invoice-prices';
import { buildVendorInsert } from '@/lib/vendor-universe/insert-vendor';
import {
  selectEligibleItems,
  researchSavingsForItems,
  type ResearchRunResult,
} from '@/lib/buy-agent/engine';
import type { ResearchFn } from '@/lib/buy-agent/research';

interface Sb {
  from: SupabaseClient['from'];
  rpc: SupabaseClient['rpc'];
}

// ─── Proposal builders ───────────────────────────────────────────────────────

interface AddInventoryArgs {
  items: {
    name: string;
    quantity: number;
    unit?: string;
    category?: string;
    identifier?: { kind: IdentifierKind; value: string };
  }[];
  /** Optional: omit it and the card collects the room with tap-to-pick chips. */
  room?: string;
}

interface RoomRow {
  id: string;
  name: string;
  locations: { name: string } | { name: string }[] | null;
}

/** What a room name resolved to: exactly one room, or nothing usable. */
type RoomMatch =
  | { status: 'ok'; roomId: string; roomName: string }
  | { status: 'none' | 'ambiguous'; options: string[] };

/**
 * Match a user-stated room name against the org's rooms with the 0/1/2+
 * contract (PM-168). Two facilities can share a room name (both have a
 * "Storage" — the PM-335 wrong-facility hazard), so the display form is
 * "Room (Building)" whenever the bare name is ambiguous, and an ambiguous ask
 * reports the qualified options instead of guessing.
 *
 * Returns rather than throws: a miss is normal input, not a fault, and the
 * caller decides whether to fall back to the card's room picker (add-inventory)
 * or to report the options back to the model (move-stock, which needs a
 * destination before it can validate anything else).
 */
async function matchRoom(sb: Sb, orgId: string, room: string): Promise<RoomMatch> {
  const want = room.trim().toLowerCase();

  const { data, error } = await sb
    .from('rooms')
    .select('id, name, locations(name)')
    .eq('organization_id', orgId);
  if (error) throw new Error(error.message);
  const rooms = ((data ?? []) as RoomRow[]).map((r) => {
    const loc = Array.isArray(r.locations) ? r.locations[0] : r.locations;
    return { id: r.id, name: r.name.trim(), building: loc?.name?.trim() ?? null };
  });

  const bareCounts = new Map<string, number>();
  for (const r of rooms) {
    const k = r.name.toLowerCase();
    bareCounts.set(k, (bareCounts.get(k) ?? 0) + 1);
  }
  const qualified = (r: (typeof rooms)[number]): string =>
    r.building && (bareCounts.get(r.name.toLowerCase()) ?? 0) > 1
      ? `${r.name} (${r.building})`
      : r.name;

  // Accept either the bare name or the qualified "Room (Building)" form.
  const matches = want
    ? rooms.filter((r) => r.name.toLowerCase() === want || qualified(r).toLowerCase() === want)
    : [];
  if (matches.length === 1) {
    const m = matches[0]!;
    return { status: 'ok', roomId: m.id, roomName: qualified(m) };
  }
  if (matches.length > 1) {
    return { status: 'ambiguous', options: matches.map(qualified) };
  }
  return { status: 'none', options: rooms.map(qualified) };
}

/**
 * Verify a room id the CLIENT supplied (from the card's picker) really belongs
 * to this org, and return its display name. Never trust the id on the wire: it
 * is the one part of a confirmed add that does not come from the persisted
 * proposal, so it gets the same org check the file-intake path applies.
 */
export async function resolveConfirmedRoom(
  sb: Sb,
  orgId: string,
  roomId: string,
): Promise<{ roomId: string; roomName: string } | null> {
  const { data, error } = await sb
    .from('rooms')
    .select('id, name')
    .eq('organization_id', orgId)
    .eq('id', roomId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  return { roomId: data.id, roomName: data.name.trim() };
}

/**
 * Stage an add. The room is NEVER a blocker here: an unstated, misspelled, or
 * ambiguous room stages with `roomId: null` and the card asks with tap-to-pick
 * chips. Asking in prose used to cost a whole round trip and — when the model
 * dropped the option list — dead-ended the user with "the available rooms are:"
 * and nothing after it.
 */
export async function buildAddInventoryProposal(
  sb: Sb,
  orgId: string,
  args: AddInventoryArgs,
): Promise<ToolWriteResult> {
  const match = args.room?.trim() ? await matchRoom(sb, orgId, args.room) : null;
  return {
    kind: 'write',
    proposal: {
      tool: 'add-inventory',
      items: args.items.map((it) => ({
        name: it.name,
        quantity: it.quantity,
        unit: it.unit ?? '',
        ...(it.category ? { category: it.category } : {}),
        ...(it.identifier ? { identifier: it.identifier } : {}),
      })),
      roomId: match?.status === 'ok' ? match.roomId : null,
      roomName: match?.status === 'ok' ? match.roomName : null,
    },
  };
}

interface ItemArgs {
  itemId: string;
}
async function resolveItemName(sb: Sb, orgId: string, itemId: string): Promise<string> {
  const { data, error } = await sb
    .from('inventory_items')
    .select('id, display_name')
    .eq('organization_id', orgId)
    .eq('id', itemId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) {
    throw new ToolError(
      'not found',
      'No inventory item with that id — ground the itemId with search-inventory first.',
    );
  }
  return (data as { display_name: string }).display_name;
}

interface AdjustQuantityArgs extends ItemArgs {
  delta: number;
  reason: string;
}
export async function buildAdjustQuantityProposal(
  sb: Sb,
  orgId: string,
  args: AdjustQuantityArgs,
): Promise<ToolWriteResult> {
  const itemName = await resolveItemName(sb, orgId, args.itemId);
  return {
    kind: 'write',
    proposal: {
      tool: 'adjust-quantity',
      itemId: args.itemId,
      itemName,
      delta: args.delta,
      reason: args.reason,
    },
  };
}

/**
 * Resolve a source item for a move: its display name, current room, and
 * on-hand — everything `buildMoveStockProposal` needs to validate and label
 * the transfer. Returns null when the item is missing (soft-removed or wrong
 * org) or has no room to move out of.
 */
interface MoveSource {
  name: string;
  roomId: string;
  roomName: string;
  onHand: number;
}
async function resolveItemForMove(
  sb: Sb,
  orgId: string,
  itemId: string,
): Promise<MoveSource | null> {
  const { data, error } = await sb
    .from('inventory_items')
    .select('id, display_name, quantity_on_hand, room_id, rooms(name)')
    .eq('organization_id', orgId)
    .eq('id', itemId)
    .is('removed_at', null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const row = data as {
    display_name: string;
    quantity_on_hand: number | null;
    room_id: string | null;
    rooms: { name: string } | { name: string }[] | null;
  };
  if (!row.room_id) return null;
  const room = Array.isArray(row.rooms) ? row.rooms[0] : row.rooms;
  return {
    name: row.display_name,
    roomId: row.room_id,
    roomName: room?.name?.trim() ?? 'its room',
    onHand: row.quantity_on_hand ?? 0,
  };
}

interface MoveStockArgs extends ItemArgs {
  toRoom: string;
  quantity: number;
}
/**
 * Build a move-stock proposal — an internal room-to-room transfer (the "move
 * instead of buy" action). Returns a rich error (not a bare category) when the
 * item is ungrounded, the destination is unknown/ambiguous, the source and
 * destination are the same room, or the source room lacks the on-hand, so the
 * model can self-correct or re-ask. The actual transfer runs on confirm.
 */
export async function buildMoveStockProposal(
  sb: Sb,
  orgId: string,
  args: MoveStockArgs,
): Promise<ToolResult> {
  const source = await resolveItemForMove(sb, orgId, args.itemId);
  if (!source) {
    return {
      kind: 'error',
      error: 'not found',
      detail:
        'That item is not in inventory — ground the itemId with search-inventory before moving stock.',
    };
  }

  // A bad/ambiguous destination comes back as options, not a throw — the model
  // gets them in `detail` and re-asks naming real rooms. A DB read failure still
  // throws, so the route logs and classifies it as a temporary failure instead
  // of mislabeling an outage as the user naming a bad room.
  const match = await matchRoom(sb, orgId, args.toRoom);
  if (match.status !== 'ok') {
    return {
      kind: 'error',
      error: 'invalid input',
      detail:
        match.status === 'ambiguous'
          ? `More than one room is named "${args.toRoom.trim()}": ${match.options.join(', ')}. Ask the user which one they mean.`
          : `There is no room named "${args.toRoom.trim()}". Ask the user to pick one of: ${match.options.join(', ')}`,
    };
  }
  const dest = match;

  if (dest.roomId === source.roomId) {
    return {
      kind: 'error',
      error: 'invalid input',
      detail: `${source.name} is already in ${dest.roomName} — pick a different destination room.`,
    };
  }
  if (source.onHand < args.quantity) {
    return {
      kind: 'error',
      error: 'invalid input',
      detail: `Only ${source.onHand} of ${source.name} on hand in ${source.roomName}; can't move ${args.quantity}.`,
    };
  }

  return {
    kind: 'write',
    proposal: {
      tool: 'move-stock',
      itemId: args.itemId,
      itemName: source.name,
      fromRoomName: source.roomName,
      toRoomId: dest.roomId,
      toRoomName: dest.roomName,
      quantity: args.quantity,
    },
  };
}

interface SoftRemoveArgs extends ItemArgs {
  reason: string;
}
export async function buildSoftRemoveItemProposal(
  sb: Sb,
  orgId: string,
  args: SoftRemoveArgs,
): Promise<ToolWriteResult> {
  const itemName = await resolveItemName(sb, orgId, args.itemId);
  return {
    kind: 'write',
    proposal: { tool: 'soft-remove-item', itemId: args.itemId, itemName, reason: args.reason },
  };
}

interface RecArgs {
  recId: string;
}

const REC_NOT_FOUND =
  'No recommendation with that id — ground the recId with list-active-recs first.';

async function resolveRecLabel(sb: Sb, orgId: string, recId: string): Promise<string> {
  const { data, error } = await sb
    .from('recommendations')
    .select(
      'id, inventory_items(display_name), suggested_vendor:vendors!recommendations_suggested_vendor_id_fkey(name), est_annual_savings',
    )
    .eq('organization_id', orgId)
    .eq('id', recId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new ToolError('not found', REC_NOT_FOUND);
  interface Row {
    inventory_items: { display_name: string | null } | null;
    suggested_vendor: { name: string } | null;
    est_annual_savings: number | null;
  }
  const r = data as unknown as Row;
  const item = r.inventory_items?.display_name ?? 'Item';
  const vendor = r.suggested_vendor?.name ?? 'Vendor';
  const savings = r.est_annual_savings
    ? `, save $${Math.round(r.est_annual_savings).toLocaleString()}/yr`
    : '';
  return `${item} — ${vendor}${savings}`;
}

interface SnoozeRecArgs extends RecArgs {
  until: string;
}
export async function buildSnoozeRecProposal(
  sb: Sb,
  orgId: string,
  args: SnoozeRecArgs,
): Promise<ToolWriteResult> {
  const humanLabel = await resolveRecLabel(sb, orgId, args.recId);
  return {
    kind: 'write',
    proposal: { tool: 'snooze-rec', recId: args.recId, humanLabel, until: args.until },
  };
}

export async function buildUnsnoozeRecProposal(
  sb: Sb,
  orgId: string,
  args: RecArgs,
): Promise<ToolWriteResult> {
  const humanLabel = await resolveRecLabel(sb, orgId, args.recId);
  return {
    kind: 'write',
    proposal: { tool: 'unsnooze-rec', recId: args.recId, humanLabel },
  };
}

interface DismissRecArgs extends RecArgs {
  note?: string;
}
export async function buildDismissRecProposal(
  sb: Sb,
  orgId: string,
  args: DismissRecArgs,
): Promise<ToolWriteResult> {
  const humanLabel = await resolveRecLabel(sb, orgId, args.recId);
  return {
    kind: 'write',
    proposal: { tool: 'dismiss-rec', recId: args.recId, humanLabel, note: args.note },
  };
}

interface AcceptRecArgs extends RecArgs {
  note?: string;
}
export async function buildAcceptRecProposal(
  sb: Sb,
  orgId: string,
  args: AcceptRecArgs,
): Promise<ToolWriteResult> {
  // Single query joins the inventory item + suggested vendor so the proposal
  // card knows current_vendor → suggested_vendor at render time.
  const { data, error } = await sb
    .from('recommendations')
    .select(
      'id, inventory_item_id, inventory_items!inner(display_name, primary_vendor), suggested_vendor:suggested_vendor_id(name)',
    )
    .eq('organization_id', orgId)
    .eq('id', args.recId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new ToolError('not found', REC_NOT_FOUND);

  const row = data as unknown as {
    inventory_item_id: string;
    inventory_items: { display_name: string; primary_vendor: string | null } | null;
    suggested_vendor: { name: string } | null;
  };
  const humanLabel = row.inventory_items?.display_name ?? 'recommendation';
  return {
    kind: 'write',
    proposal: {
      tool: 'accept-rec',
      recId: args.recId,
      humanLabel,
      note: args.note,
      itemId: row.inventory_item_id,
      currentVendor: row.inventory_items?.primary_vendor ?? null,
      suggestedVendor: row.suggested_vendor?.name ?? null,
    },
  };
}

interface SetOptModeArgs {
  newMode: 'smart' | 'cheapest' | 'consolidated';
}
export function buildSetOptimizationModeProposal(
  _sb: Sb,
  _orgId: string,
  args: SetOptModeArgs,
): Promise<ToolWriteResult> {
  return Promise.resolve({
    kind: 'write',
    proposal: { tool: 'set-optimization-mode', newMode: args.newMode },
  });
}

interface ConfirmInvoiceArgs {
  invoiceId: string;
  lines: { inventoryItemId: string; quantity: number }[];
}
export async function buildConfirmInvoiceProposal(
  sb: Sb,
  orgId: string,
  args: ConfirmInvoiceArgs,
): Promise<ToolWriteResult> {
  if (args.lines.length === 0) {
    throw new ToolError(
      'invalid input',
      "No lines to confirm — pass review-invoice's matched lines.",
    );
  }
  const { data: invoiceRow, error: invErr } = await sb
    .from('invoices')
    .select('id, vendor_name, parsed_lines')
    .eq('organization_id', orgId)
    .eq('id', args.invoiceId)
    .maybeSingle();
  if (invErr) throw new Error(invErr.message);
  if (!invoiceRow) {
    throw new ToolError(
      'not found',
      'No invoice with that id — ground the invoiceId with list-pending-invoices first.',
    );
  }
  const parsedLines = ((invoiceRow as { parsed_lines?: unknown }).parsed_lines ?? []) as Parameters<
    typeof unitPriceFromParsedLines
  >[1];

  const itemIds = [...new Set(args.lines.map((l) => l.inventoryItemId))];
  const { data: itemsData, error: itemsErr } = await sb
    .from('inventory_items')
    .select('id, display_name')
    .eq('organization_id', orgId)
    .in('id', itemIds)
    .is('removed_at', null);
  if (itemsErr) throw new Error(itemsErr.message);
  const byId = new Map(
    ((itemsData ?? []) as { id: string; display_name: string }[]).map((it) => [
      it.id,
      it.display_name,
    ]),
  );

  const missing = itemIds.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw new ToolError(
      'invalid input',
      `These items are not in this org or were removed: ${missing.join(', ')}. Re-run review-invoice and use its matched lines.`,
    );
  }

  return {
    kind: 'write',
    proposal: {
      tool: 'confirm-invoice',
      invoiceId: args.invoiceId,
      vendorName: (invoiceRow as { vendor_name: string | null }).vendor_name ?? 'Unknown vendor',
      lines: args.lines.map((l) => {
        const displayName = byId.get(l.inventoryItemId)!;
        return {
          inventoryItemId: l.inventoryItemId,
          displayName,
          quantity: l.quantity,
          unitPrice: unitPriceFromParsedLines(displayName, parsedLines),
        };
      }),
    },
  };
}

interface AddVendorArgs {
  name: string;
  website?: string;
  tier?: 1 | 2 | 3;
  notes?: string;
}
export async function buildAddVendorProposal(
  sb: Sb,
  orgId: string,
  args: AddVendorArgs,
): Promise<ToolWriteResult> {
  // vendors has no per-org name uniqueness, so "add Sysco" twice would confirm
  // straight into a duplicate row. Refuse at build time, where the model can
  // still tell the user the vendor is already there.
  const name = args.name.trim();
  const { data, error } = await sb
    .from('vendors')
    .select('id')
    .eq('organization_id', orgId)
    .ilike('name', name);
  if (error) throw new Error(error.message);
  if ((data ?? []).length > 0) {
    throw new ToolError('invalid input', `${name} is already in your vendor list`);
  }
  return {
    kind: 'write',
    proposal: {
      tool: 'add-vendor',
      name: args.name,
      website: args.website,
      tier: args.tier,
      notes: args.notes,
    },
  };
}

interface RemoveVendorArgs {
  vendorId: string;
}
export async function buildRemoveVendorProposal(
  sb: Sb,
  orgId: string,
  args: RemoveVendorArgs,
): Promise<ToolWriteResult> {
  const { data, error } = await sb
    .from('vendors')
    .select('id, name')
    .eq('organization_id', orgId)
    .eq('id', args.vendorId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) {
    throw new ToolError(
      'not found',
      'No vendor with that id — ground the vendorId with list-vendors first.',
    );
  }
  return {
    kind: 'write',
    proposal: {
      tool: 'remove-vendor',
      vendorId: args.vendorId,
      vendorName: (data as { name: string }).name,
    },
  };
}

type ServiceClient = SupabaseClient<Database>;

// find-savings triggers the Buy Agent. Single-item re-scans one item; bulk scans
// all eligible items. The proposal carries no DB mutation — the actual research
// (and the recommendations it writes) happens at confirm time. selectEligibleItems
// is injectable so the bulk-count path is unit-testable without the live engine.
export async function buildFindSavingsProposal(
  sb: ServiceClient,
  orgId: string,
  args: { itemId?: string },
  deps: { selectItems?: typeof selectEligibleItems } = {},
): Promise<ToolResult> {
  if (args.itemId) {
    const { data, error } = await sb
      .from('inventory_items')
      .select('id, display_name')
      .eq('organization_id', orgId)
      .eq('id', args.itemId)
      .is('removed_at', null)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      throw new ToolError(
        'not found',
        'That item is not in inventory or was removed — ground the itemId with search-inventory.',
      );
    }
    const itemName = (data as { display_name: string }).display_name;
    return {
      kind: 'write',
      proposal: { tool: 'find-savings', scope: 'item', itemId: args.itemId, itemName },
    };
  }

  // Bulk: resolve the real eligible count so the explainer sets honest expectations.
  // Nothing eligible → a read-style result (no confirm button) rather than a no-op
  // proposal the user would confirm only to get "0 researched".
  const selectItems = deps.selectItems ?? selectEligibleItems;
  const items = await selectItems(sb, orgId, {});
  if (items.length === 0) {
    return {
      kind: 'read',
      data: {
        eligible: 0,
        message: 'Nothing new to research — every active item already has a fresh recommendation.',
      },
      resultCount: 0,
    };
  }
  return {
    kind: 'write',
    proposal: { tool: 'find-savings', scope: 'bulk', eligibleCount: items.length },
  };
}

// ─── Confirm dispatchers ─────────────────────────────────────────────────────
// Invoked by /api/chat/proposals/[messageId]/confirm after capability re-check.
// Each one calls the gated RPC via the existing helpers in lib/inventory/writes.ts.

export async function confirmAdjustQuantity(
  sb: Sb,
  proposal: Extract<WriteProposal, { tool: 'adjust-quantity' }>,
): Promise<void> {
  await applyInventoryChange(sb, {
    itemId: proposal.itemId,
    delta: proposal.delta,
    source: 'manual',
    proof: { kind: 'user_stated' },
  });
}

export async function confirmMoveStock(
  sb: Sb,
  proposal: Extract<WriteProposal, { tool: 'move-stock' }>,
): Promise<void> {
  // Same seam as POST /api/inventory/[id]/transfer: apply_transfer moves the
  // quantity, merging into the destination room's same-product row and logging
  // the Transfer event. RLS-scoped; 'manual' because the user directed it.
  const { error } = await sb.rpc('apply_transfer', {
    p_from_item: proposal.itemId,
    p_to_room_id: proposal.toRoomId,
    p_quantity: proposal.quantity,
    p_source: 'manual',
  });
  if (error) throw new Error(error.message);
}

export async function confirmSoftRemoveItem(
  sb: Sb,
  proposal: Extract<WriteProposal, { tool: 'soft-remove-item' }>,
): Promise<void> {
  await softRemoveInventoryItem(sb, { itemId: proposal.itemId, reason: proposal.reason });
}

export async function confirmSnoozeRec(
  sb: Sb,
  proposal: Extract<WriteProposal, { tool: 'snooze-rec' }>,
): Promise<void> {
  await snoozeRecommendation(sb, { recId: proposal.recId, until: proposal.until });
}

export async function confirmUnsnoozeRec(
  sb: Sb,
  proposal: Extract<WriteProposal, { tool: 'unsnooze-rec' }>,
): Promise<void> {
  await unsnoozeRecommendation(sb, { recId: proposal.recId });
}

export interface ConfirmAcceptRecResult {
  accepted: true;
  vendorSet: boolean;
  vendorError?: string;
}

/**
 * The workspace the commands seam scopes an accept or dismiss to. The confirm
 * route hands the dispatcher the user's RLS client but no session, and
 * recommendations_select shows a row only where organization_id =
 * current_organization_id() — so the org read back through that client is the
 * caller's own, never one a proposal names.
 */
async function recOrganization(
  sb: SupabaseClient<Database>,
  recId: string,
): Promise<string | null> {
  const { data, error } = await sb
    .from('recommendations')
    .select('organization_id')
    .eq('id', recId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data?.organization_id ?? null;
}

const REC_CHANGED =
  'that recommendation has changed since this card was made, so ask Argus to prepare it again';

/**
 * The seam reads the rec before its RPC runs, so it refuses a rec that is gone
 * (`not found:`) or no longer open to this decision (`conflict:` — accepted,
 * dismissed, snoozed or replaced since the card was staged) on its own. Neither is the reader's access:
 * a coworker changed the rec. So the receipt says that, as a `not found` the
 * phone answers with "Prepare again" — never `permission denied`, which tells a
 * manager to have their access reviewed and offers no retry. A raw `conflict:`
 * would be no better: it carries no word the sanitizer knows and reads
 * "temporary failure", an invitation to retry the same stale card. The one real
 * permission refusal, the RPC's capability check, passes through untouched.
 */
function recRefusal(err: unknown): unknown {
  if (err instanceof RecommendationCommandError && err.kind !== 'rpc') {
    return new ToolError('not found', REC_CHANGED);
  }
  return err;
}

export async function confirmDismissRec(
  sb: SupabaseClient<Database>,
  proposal: Extract<WriteProposal, { tool: 'dismiss-rec' }>,
): Promise<void> {
  // The same seam POST /api/recommendations/[id]/dismiss and the phone's dismiss
  // run: it re-reads the rec, treats an already dismissed one as done (no second
  // write) and refuses one a coworker accepted or replaced since the card was made.
  const organizationId = await recOrganization(sb, proposal.recId);
  if (!organizationId) throw new ToolError('not found', REC_CHANGED);
  try {
    await dismissRecommendation(sb, {
      recommendationId: proposal.recId,
      organizationId,
      note: proposal.note,
    });
  } catch (err) {
    throw recRefusal(err);
  }
}

export async function confirmAcceptRec(
  sb: SupabaseClient<Database>,
  proposal: Extract<WriteProposal, { tool: 'accept-rec' }>,
): Promise<ConfirmAcceptRecResult> {
  // The same seam POST /api/recommendations/[id]/accept runs: it accepts through
  // accept_recommendation AND records the accepted rec as spend, so a rec accepted
  // here reaches the Spend report exactly as one accepted on the Buy board does. A
  // rec that is already accepted is the seam's replay — no second spend row.
  const organizationId = await recOrganization(sb, proposal.recId);
  // Invisible through RLS means gone (a proposal is stored server-side, so it
  // never names another workspace's rec) — the same story as the seam's not_found.
  if (!organizationId) throw new ToolError('not found', REC_CHANGED);
  try {
    await acceptRecommendation(sb, {
      recommendationId: proposal.recId,
      organizationId,
      note: proposal.note,
    });
  } catch (err) {
    throw recRefusal(err);
  }

  // No vendor change to make — skip the secondary write.
  if (!proposal.suggestedVendor || proposal.suggestedVendor === proposal.currentVendor) {
    return { accepted: true, vendorSet: false };
  }

  try {
    await updateInventoryMetadata(sb, {
      itemId: proposal.itemId,
      primaryVendor: proposal.suggestedVendor,
    });
    return { accepted: true, vendorSet: true };
  } catch (err) {
    return {
      accepted: true,
      vendorSet: false,
      vendorError: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function confirmSetOptimizationMode(
  sb: Sb,
  proposal: Extract<WriteProposal, { tool: 'set-optimization-mode' }>,
): Promise<void> {
  await setOrgSetting(sb, {
    key: 'optimization.default_mode',
    value: proposal.newMode,
  });
}

// Unlike the other dispatchers, this one ignores the user's SSR client: recs are
// deny-direct-write and engine_upsert_savings_rec is service-role-only, so the
// confirm route hands in a service-role client and the session's orgId (tenant
// scoping is the caller's job — same boundary as POST /api/buy/research). The
// engine fns are injectable so the wiring is testable without the live API.
export async function confirmFindSavings(
  serviceSb: ServiceClient,
  orgId: string,
  proposal: Extract<WriteProposal, { tool: 'find-savings' }>,
  deps: { selectItems?: typeof selectEligibleItems; research?: ResearchFn } = {},
): Promise<ResearchRunResult> {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('Price research is not configured yet (missing ANTHROPIC_API_KEY)');
  }
  const selectItems = deps.selectItems ?? selectEligibleItems;
  const items = await selectItems(
    serviceSb,
    orgId,
    proposal.scope === 'item' ? { onlyItemId: proposal.itemId } : {},
  );
  return researchSavingsForItems(serviceSb, orgId, items, deps.research);
}

// The one dynamic receipt — its text depends on the run result, not just the
// proposal (so the confirm route special-cases it instead of using humanReceipt).
export function findSavingsReceipt(
  proposal: Extract<WriteProposal, { tool: 'find-savings' }>,
  result: ResearchRunResult,
): string {
  if (proposal.scope === 'item') {
    return result.created > 0
      ? `✓ Researched ${proposal.itemName} — found a cheaper vendor.`
      : `✓ Researched ${proposal.itemName} — no cheaper vendor found.`;
  }
  const recs = `${result.created} new savings opportunit${result.created === 1 ? 'y' : 'ies'}`;
  const skipped = result.skipped.length > 0 ? ` (${result.skipped.length} skipped)` : '';
  const items = `${result.researched} item${result.researched === 1 ? '' : 's'}`;
  return `✓ Scanned ${items} — found ${recs}${skipped}.`;
}

export async function confirmConfirmInvoice(
  sb: Sb,
  proposal: Extract<WriteProposal, { tool: 'confirm-invoice' }>,
): Promise<{ invoiceId: string }> {
  await confirmInvoiceParse(sb, {
    invoiceId: proposal.invoiceId,
    confirmedLines: proposal.lines.map((l) => ({
      inventory_item_id: l.inventoryItemId,
      quantity: l.quantity,
    })),
  });
  return { invoiceId: proposal.invoiceId };
}

export async function confirmAddVendor(
  sb: Sb,
  orgId: string,
  userId: string,
  proposal: Extract<WriteProposal, { tool: 'add-vendor' }>,
): Promise<void> {
  const { error } = await sb
    .from('vendors')
    .insert(
      buildVendorInsert({
        organizationId: orgId,
        createdBy: userId,
        name: proposal.name,
        discoveredVia: 'manual',
        website: proposal.website ?? null,
        notes: proposal.notes ?? null,
        tier: proposal.tier ?? null,
        verifyBeforeOrdering: false,
        trustScore: proposal.tier === 1 ? 80 : proposal.tier === 2 ? 70 : 60,
      }),
    )
    .select('id')
    .single();
  if (error) throw new Error(error.message);
}

export async function confirmRemoveVendor(
  sb: Sb,
  orgId: string,
  proposal: Extract<WriteProposal, { tool: 'remove-vendor' }>,
): Promise<void> {
  const { error } = await sb
    .from('vendors')
    .delete()
    .eq('id', proposal.vendorId)
    .eq('organization_id', orgId);
  if (error) {
    // 23503 = foreign_key_violation: recommendations, restock orders and the
    // Argus tables reference vendors with NO ACTION, so any vendor with history
    // refuses a hard delete. Say so on the receipt instead of "temporary failure".
    if (error.code === '23503') {
      throw new ToolError(
        'invalid input',
        `${proposal.vendorName} is on recommendations or orders, so it can't be removed`,
      );
    }
    throw new Error(error.message);
  }
}

// Stock every requested item. An identifier (NDC/UPC/…) takes precedence and
// pins the exact SKU; otherwise the name is matched against the vertical
// catalog and, on a miss, a canonical is auto-created from the user's own input
// so the add NEVER fails on an incomplete catalog (same "hard-limit #4"
// strategy as the manual add in /api/inventory and the "Describe it" batch add
// in /api/chat/confirm — all three share resolveOrCreateCanonical). The user's
// stated unit is preserved; the resolved canonical's category is auto-assigned.
export async function confirmAddInventory(
  sb: SupabaseClient,
  service: SupabaseClient,
  orgId: string,
  vertical: string,
  proposal: Extract<WriteProposal, { tool: 'add-inventory' }>,
): Promise<{ inserted: number; unmatched: { name: string; quantity: number }[] }> {
  const canonicals = await loadCanonicalCatalog(sb, vertical);

  // PM-253: prefetch the org's canonical_redirects once (RLS-scoped, the table
  // is small) instead of paying a per-item lookup inside the resolve loop —
  // mirrors the canonicals prefetch above.
  const { data: redirectRows, error: redirectsError } = await sb
    .from('canonical_redirects')
    .select('from_canonical_item_id, to_canonical_item_id');
  if (redirectsError) throw new Error(redirectsError.message);
  const redirects = redirectRows ?? [];

  interface Resolved {
    canonicalId: string;
    displayName: string;
    quantity: number;
    unit: string | null;
    category: string | null;
  }
  const resolved: Resolved[] = [];

  for (const it of proposal.items) {
    const userUnit = it.unit?.trim() || null;

    // Identifier path: if it resolves to a canonical in this vertical, use it.
    // A miss (unknown barcode / wrong vertical) falls through to the name path
    // rather than failing the whole add.
    if (it.identifier) {
      const cid = await resolveCanonicalByIdentifier(
        sb,
        orgId,
        it.identifier.kind,
        it.identifier.value,
      );
      const c = cid ? canonicals.find((x) => x.id === cid) : undefined;
      if (c) {
        resolved.push({
          canonicalId: c.id,
          displayName: c.canonical_name,
          quantity: it.quantity,
          unit: userUnit ?? c.unit_of_measure,
          category: c.category,
        });
        continue;
      }
    }

    const r = await resolveOrCreateCanonical(sb, service, {
      vertical,
      displayName: it.name,
      unit: it.unit,
      category: it.category,
      canonicals,
      redirects,
      orgId,
    });
    resolved.push({
      canonicalId: r.id,
      displayName: r.displayName,
      quantity: it.quantity,
      unit: userUnit ?? r.unit,
      category: r.category ?? it.category ?? null,
    });
  }

  await Promise.all(
    resolved.map(async (m) => {
      const id = await createInventoryItem(sb, {
        canonicalItemId: m.canonicalId,
        displayName: m.displayName,
        initialQuantity: m.quantity,
        source: 'manual',
        // The room the user confirmed (PM-168) — required on the proposal, so
        // a chat add can never silently land in Unassigned.
        locationId: proposal.roomId,
      });
      // create_inventory_item only stores canonical/name/qty/source — persist the
      // unit (preserving what the user said) and the auto-assigned category via
      // the gated metadata RPC. Non-fatal: the item exists either way.
      if (m.unit || m.category) {
        try {
          await updateInventoryMetadata(sb, { itemId: id, unit: m.unit, category: m.category });
        } catch {
          /* metadata is best-effort; the user can edit it later */
        }
      }
    }),
  );

  // orgId is bound via RLS on inventory_items inserts; the param is kept here
  // for symmetry with the route signature and future audit metadata.
  void orgId;

  return { inserted: resolved.length, unmatched: [] };
}

interface EditInventoryArgs {
  itemId: string;
  displayName?: string;
  category?: string;
  unit?: string;
  reorderPoint?: number;
  primaryVendor?: string;
}

export async function buildEditInventoryProposal(
  sb: Sb,
  orgId: string,
  args: EditInventoryArgs,
): Promise<ToolWriteResult> {
  // 1) Load the current row.
  const { data: itemRow, error: itemErr } = await sb
    .from('inventory_items')
    .select('display_name, category, unit, reorder_point, primary_vendor')
    .eq('organization_id', orgId)
    .eq('id', args.itemId)
    .is('removed_at', null)
    .maybeSingle();
  if (itemErr) throw new Error(itemErr.message);
  if (!itemRow) {
    throw new ToolError(
      'not found',
      'That item is not in inventory or was removed — ground the itemId with search-inventory.',
    );
  }
  const current = itemRow;

  // 2) Resolve primaryVendor (0 / 1 / 2+ candidate contract).
  let resolvedVendor: string | undefined;
  if (args.primaryVendor !== undefined) {
    const lookup = args.primaryVendor.trim();
    const { data: vendors, error: vendorErr } = await sb
      .from('vendors')
      .select('name')
      .eq('organization_id', orgId)
      .ilike('name', lookup);
    if (vendorErr) throw new Error(vendorErr.message);
    const matches = (vendors ?? []) as { name: string }[];
    if (matches.length === 0) {
      throw new ToolError(
        'invalid input',
        `No vendor named "${lookup}" in your vendor universe — add it first or pick a known one.`,
      );
    }
    if (matches.length > 1) {
      throw new ToolError(
        'invalid input',
        `Multiple vendors match "${lookup}": ${matches.map((v) => v.name).join(', ')}. Ask the user which one.`,
      );
    }
    resolvedVendor = matches[0]!.name;
  }

  // 3) Compute the diff — only fields that were passed AND differ from current.
  const diff: Record<string, { from: unknown; to: unknown }> = {};
  if (args.displayName !== undefined && args.displayName !== current.display_name) {
    diff.displayName = { from: current.display_name, to: args.displayName };
  }
  if (args.category !== undefined && args.category !== current.category) {
    diff.category = { from: current.category, to: args.category };
  }
  if (args.unit !== undefined && args.unit !== current.unit) {
    diff.unit = { from: current.unit, to: args.unit };
  }
  if (args.reorderPoint !== undefined && args.reorderPoint !== current.reorder_point) {
    diff.reorderPoint = { from: current.reorder_point, to: args.reorderPoint };
  }
  if (resolvedVendor !== undefined && resolvedVendor !== current.primary_vendor) {
    diff.primaryVendor = { from: current.primary_vendor, to: resolvedVendor };
  }

  // 4) Empty-patch guard.
  if (Object.keys(diff).length === 0) {
    throw new ToolError('invalid input', 'Nothing to change — those values are already set.');
  }

  return {
    kind: 'write',
    proposal: {
      tool: 'edit-inventory',
      itemId: args.itemId,
      itemName: current.display_name,
      diff: diff,
    },
  };
}

export async function confirmEditInventory(
  sb: Sb,
  proposal: Extract<WriteProposal, { tool: 'edit-inventory' }>,
): Promise<void> {
  await updateInventoryMetadata(sb, {
    itemId: proposal.itemId,
    displayName: proposal.diff.displayName?.to,
    category: proposal.diff.category?.to ?? null,
    unit: proposal.diff.unit?.to ?? null,
    reorderPoint: proposal.diff.reorderPoint?.to ?? null,
    primaryVendor: proposal.diff.primaryVendor?.to ?? null,
  });
}
