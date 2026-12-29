// Loader for the per-item activity timeline (PM-266 Phase 1). Reads an item's
// stock-change ledger (joining the acting user's name), its recommendation
// lifecycle timestamps, and its receiving variances, then hands plain rows to the
// pure buildItemTimeline. Kept apart from the producer so the timeline logic stays
// Supabase-free and unit-tested.
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildItemTimeline,
  type TimelineChangeRow,
  type TimelineLifecycleRow,
  type TimelineVarianceRow,
} from './build-timeline';
import type { TimelineEvent } from './timeline';
import { actorName, one, type Embed, type UserEmbed } from '@/lib/supabase/embed';
import { automaticChangeOf, isAutomaticCameraChange } from '@/lib/cameras/autonomous-mode';
import { loadAutomaticCameraNames } from '@/lib/cameras/automatic-change-load';

interface Sb {
  from: SupabaseClient['from'];
}

interface ChangeRow {
  id: string;
  quantity_delta: number;
  source: string | null;
  created_at: string;
  transfer_id: string | null;
  undo_of_change_id: string | null;
  notes: string | null;
  created_by: string | null;
  inference_result_id: string | null;
  actor: Embed<UserEmbed>;
}

interface RecRow {
  id: string;
  approved_at: string | null;
  purchased_at: string | null;
  received_at: string | null;
  approver: Embed<UserEmbed>;
  receiver: Embed<UserEmbed>;
}

interface DiscRow {
  id: string;
  expected_value: number | null;
  observed_value: number | null;
  notes: string | null;
  created_at: string;
}

interface RequestRow {
  id: string;
  quantity: number;
  status: string;
  created_at: string;
  updated_at: string;
  decided_at: string | null;
  sent_at: string | null;
  received_at: string | null;
  received_quantity: number | null;
  denial_reason: string | null;
  requested_by_name: string | null;
  received_by_name: string | null;
  decider: Embed<UserEmbed>;
  sender: Embed<UserEmbed>;
}

/**
 * Turn one stock request into the lifecycle rows it earned — the ask, and then each
 * decision/hand-off that actually happened — so a request's whole story folds into the
 * item's timeline as calm note rows (no balance change; the receipt's transfer is what
 * moves the count and shows up on its own). A denial carries its reason; a receipt carries
 * what actually arrived vs. what was asked, so a short delivery is visible.
 */
function requestLifecycleRows(r: RequestRow): TimelineLifecycleRow[] {
  const rows: TimelineLifecycleRow[] = [];
  rows.push({
    id: `${r.id}:asked`,
    at: r.created_at,
    note: `Asked the hub for ${r.quantity}`,
    actorName: r.requested_by_name,
  });
  if (r.status === 'denied' && r.decided_at) {
    rows.push({
      id: `${r.id}:denied`,
      at: r.decided_at,
      note: r.denial_reason ? `Request denied — ${r.denial_reason}` : 'Request denied',
      actorName: actorName(r.decider),
    });
  } else if (r.decided_at) {
    rows.push({
      id: `${r.id}:approved`,
      at: r.decided_at,
      note: 'Request approved',
      actorName: actorName(r.decider),
    });
  }
  if (r.sent_at) {
    rows.push({
      id: `${r.id}:sent`,
      at: r.sent_at,
      note: 'Sent from the hub',
      actorName: actorName(r.sender),
    });
  }
  if (r.received_at) {
    const got = r.received_quantity ?? 0;
    rows.push({
      id: `${r.id}:received`,
      at: r.received_at,
      note: got < r.quantity ? `Received ${got} of ${r.quantity}` : `Received ${got}`,
      actorName: r.received_by_name,
    });
  }
  if (r.status === 'cancelled') {
    rows.push({
      id: `${r.id}:cancelled`,
      at: r.updated_at,
      note: 'Request cancelled',
      actorName: r.requested_by_name,
    });
  }
  return rows;
}

/**
 * Build an item's timeline, or `null` when the item isn't in the caller's org
 * (so the route can answer 404). Org-scoped on every read.
 */
export async function loadItemTimeline(
  sb: Sb,
  organizationId: string,
  itemId: string,
): Promise<TimelineEvent[] | null> {
  const { data: item, error: itemErr } = await sb
    .from('inventory_items')
    .select('id, quantity_on_hand, room_id, canonical_item_id, rooms(name)')
    .eq('organization_id', organizationId)
    .eq('id', itemId)
    .is('removed_at', null)
    .maybeSingle();
  if (itemErr) throw new Error(itemErr.message);
  if (!item) return null;

  const roomName = one(item.rooms as Embed<{ name: string }>)?.name ?? null;
  const onHand = item.quantity_on_hand ?? 0;

  // Requests for THIS product in THIS room fold onto the item's timeline. Keyed by
  // (room, canonical product); skipped for a product with no canonical id (nothing to key on).
  const canonicalId = item.canonical_item_id;
  const requestsQuery = canonicalId
    ? sb
        .from('stock_requests')
        .select(
          'id, quantity, status, created_at, updated_at, decided_at, sent_at, received_at, received_quantity, denial_reason, requested_by_name, received_by_name, decider:users!stock_requests_decided_by_fkey(name, email), sender:users!stock_requests_sent_by_fkey(name, email)',
        )
        .eq('organization_id', organizationId)
        .eq('room_id', item.room_id)
        .eq('canonical_item_id', canonicalId)
        .order('created_at', { ascending: false })
        .limit(50)
    : Promise.resolve({ data: [] as RequestRow[], error: null as { message: string } | null });

  const [changesRes, recsRes, discRes, reqRes] = await Promise.all([
    sb
      .from('inventory_changes')
      .select(
        'id, quantity_delta, source, created_at, transfer_id, undo_of_change_id, notes, created_by, inference_result_id, actor:users(name, email)',
      )
      .eq('organization_id', organizationId)
      .eq('inventory_item_id', itemId)
      .order('created_at', { ascending: false })
      .limit(300),
    sb
      .from('recommendations')
      .select(
        'id, approved_at, purchased_at, received_at, approver:users!recommendations_approved_by_fkey(name, email), receiver:users!recommendations_received_by_fkey(name, email)',
      )
      .eq('organization_id', organizationId)
      .eq('inventory_item_id', itemId),
    sb
      .from('discrepancies')
      .select('id, expected_value, observed_value, notes, created_at')
      .eq('organization_id', organizationId)
      .eq('inventory_item_id', itemId)
      .eq('type', 'count_mismatch')
      .order('created_at', { ascending: false })
      .limit(100),
    requestsQuery,
  ]);
  if (changesRes.error) throw new Error(changesRes.error.message);
  if (recsRes.error) throw new Error(recsRes.error.message);
  if (discRes.error) throw new Error(discRes.error.message);
  if (reqRes.error) throw new Error(reqRes.error.message);

  const changeRows = (changesRes.data ?? []) as unknown as ChangeRow[];
  const attribution = (c: ChangeRow) => ({
    source: c.source,
    actorId: c.created_by,
    inferenceResultId: c.inference_result_id,
  });
  const cameraNames = await loadAutomaticCameraNames(
    sb,
    organizationId,
    changeRows.flatMap((c) =>
      isAutomaticCameraChange(attribution(c)) && c.inference_result_id
        ? [c.inference_result_id]
        : [],
    ),
  );
  const changes: TimelineChangeRow[] = changeRows.map((c) => {
    const automatic = automaticChangeOf(attribution(c), cameraNames);
    return {
      id: c.id,
      createdAt: c.created_at,
      delta: c.quantity_delta,
      source: c.source,
      actorName: actorName(c.actor),
      roomName,
      note: c.notes,
      transferId: c.transfer_id,
      undoOfChangeId: c.undo_of_change_id,
      ...(automatic ? { automatic } : {}),
    };
  });

  const lifecycle: TimelineLifecycleRow[] = [];
  for (const r of (recsRes.data ?? []) as unknown as RecRow[]) {
    if (r.approved_at)
      lifecycle.push({
        id: `${r.id}:approved`,
        at: r.approved_at,
        note: 'Approved',
        actorName: actorName(r.approver),
      });
    if (r.purchased_at)
      lifecycle.push({
        id: `${r.id}:purchased`,
        at: r.purchased_at,
        note: 'Marked purchased',
        actorName: null,
      });
    if (r.received_at)
      lifecycle.push({
        id: `${r.id}:received`,
        at: r.received_at,
        note: 'Received',
        actorName: actorName(r.receiver),
      });
  }

  for (const r of (reqRes.data ?? []) as unknown as RequestRow[]) {
    lifecycle.push(...requestLifecycleRows(r));
  }

  const variances: TimelineVarianceRow[] = ((discRes.data ?? []) as unknown as DiscRow[]).map(
    (d) => ({
      id: d.id,
      at: d.created_at,
      expected: d.expected_value ?? 0,
      observed: d.observed_value ?? 0,
      note: d.notes,
    }),
  );

  return buildItemTimeline({ changes, lifecycle, variances, onHand });
}
