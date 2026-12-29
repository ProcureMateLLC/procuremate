// The single stocking path for a received delivery. Extracted from the invoice
// approve route so invoice-approve and the standalone check-in route can never
// drift. New products are created roomless with source='vendor_delivery', which
// the create_inventory_item RPC routes into the org's Receiving room; existing
// items add to the room they already live in. Matched awaiting-receipt orders are
// transitioned via rec_receive with the pure reconcile decision.
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  applyInventoryChange,
  createInventoryItem,
  type ResolutionProof,
} from '@/lib/inventory/writes';
import { loadCanonicalCatalog } from '@/lib/inventory/canonical-catalog-load';
import { matchCanonical, type CanonicalItem } from '@/lib/inventory/match-canonical';
import { reconcileReceipt } from '@/lib/inventory/reconcile';
import { normalizeDeliveryLines, type DeliveryLine } from './stock-delivery';

export interface StockDeliveryResult {
  unmatched: string[];
  linesApplied: number;
  receivedMatched: number;
  pricedLines: { inventoryItemId: string; unitPrice: number | null }[];
}

interface AwaitingRecommendation {
  id: string;
  inventory_item_id: string | null;
  canonical_item_id: string | null;
  expected_qty: number | null;
}

export async function stockDelivery(
  sb: SupabaseClient,
  args: {
    organizationId: string;
    vertical: string;
    lines: DeliveryLine[];
    proof: ResolutionProof;
    invoiceId?: string | null;
    // When true, existing items are staged into the Receiving room too (via their
    // canonical), so a delivery uniformly lands in Receiving to be placed — the
    // standalone check-in flow. Invoice-approve leaves it off, so existing items
    // keep adding to the room they already live in.
    stageAllInReceiving?: boolean;
  },
): Promise<StockDeliveryResult> {
  const lines = normalizeDeliveryLines(args.lines);

  // Resolve canonicals for new lines that didn't carry one (auto-match on name).
  const needsAutoMatch = lines.some((l) => l.mode === 'new' && !l.canonical_item_id);
  const canonicalList: CanonicalItem[] = needsAutoMatch
    ? await loadCanonicalCatalog(sb, args.vertical)
    : [];
  const resolvedNew = new Map<number, string>();
  const unmatched: string[] = [];
  lines.forEach((line, idx) => {
    if (line.mode !== 'new' || line.canonical_item_id) return;
    const match = matchCanonical(line.display_name, canonicalList);
    if (match) resolvedNew.set(idx, match.id);
    else unmatched.push(line.display_name);
  });
  if (unmatched.length > 0) {
    return { unmatched, linesApplied: 0, receivedMatched: 0, pricedLines: [] };
  }

  // Awaiting-receipt orders, keyed for per-line matching (one rec per line).
  const { data: awaitingRecs, error: awaitingRecsError } = await sb
    .from('recommendations')
    .select('id, inventory_item_id, canonical_item_id, expected_qty')
    .eq('organization_id', args.organizationId)
    .eq('status', 'awaiting_receipt');
  if (awaitingRecsError) throw new Error(awaitingRecsError.message);
  const recs = (awaitingRecs ?? []) as AwaitingRecommendation[];
  const recsById = new Map(recs.map((recommendation) => [recommendation.id, recommendation]));
  const recsByItem = new Map<string, AwaitingRecommendation[]>();
  const recsByCanonical = new Map<string, AwaitingRecommendation[]>();
  for (const recommendation of recs) {
    if (recommendation.inventory_item_id) {
      const matches = recsByItem.get(recommendation.inventory_item_id) ?? [];
      matches.push(recommendation);
      recsByItem.set(recommendation.inventory_item_id, matches);
    }
    if (recommendation.canonical_item_id) {
      const matches = recsByCanonical.get(recommendation.canonical_item_id) ?? [];
      matches.push(recommendation);
      recsByCanonical.set(recommendation.canonical_item_id, matches);
    }
  }
  // When staging everything in Receiving, we need each existing item's canonical
  // + name to find-or-create its Receiving-room row. Batch-load them up front.
  const existingMeta = new Map<
    string,
    { canonicalId: string | null; name: string; zoneId: string | null }
  >();
  if (args.stageAllInReceiving) {
    const existingIds = lines
      .filter((l): l is Extract<DeliveryLine, { mode: 'existing' }> => l.mode === 'existing')
      .map((l) => l.inventory_item_id);
    if (existingIds.length > 0) {
      const { data, error } = await sb
        .from('inventory_items')
        .select('id, canonical_item_id, display_name, zone_id')
        .eq('organization_id', args.organizationId)
        .in('id', existingIds);
      if (error) throw new Error(error.message);
      for (const r of data ?? []) {
        existingMeta.set(r.id, {
          canonicalId: r.canonical_item_id,
          name: r.display_name ?? 'Item',
          zoneId: r.zone_id,
        });
      }
    }
  }

  // An explicit recommendation is a user-selected target, never a hint. Validate
  // the whole batch before the first inventory write so stale or mismatched
  // selections cannot silently fall through to another awaiting recommendation.
  const explicitRecommendationIds = new Set<string>();
  const lineRecommendations = new Map<number, AwaitingRecommendation>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.recommendation_id) continue;
    const recommendation = recsById.get(line.recommendation_id);
    if (!recommendation) {
      throw new Error('conflict: selected delivery is no longer awaiting receipt');
    }
    if (explicitRecommendationIds.has(recommendation.id)) {
      throw new Error('invalid: selected delivery cannot be applied to multiple lines');
    }
    explicitRecommendationIds.add(recommendation.id);
    lineRecommendations.set(i, recommendation);

    if (line.mode === 'existing') {
      if (recommendation.inventory_item_id !== line.inventory_item_id) {
        throw new Error('invalid: selected delivery does not match this inventory item');
      }
      continue;
    }

    const canonicalId = line.canonical_item_id ?? resolvedNew.get(i);
    if (
      recommendation.inventory_item_id !== null ||
      (recommendation.canonical_item_id !== null &&
        recommendation.canonical_item_id !== canonicalId)
    ) {
      throw new Error('invalid: selected delivery does not match this product');
    }
  }

  // Resolve every legacy fallback before any stock write. A fallback may not
  // consume a recommendation explicitly selected by another line; that would
  // apply both quantities while reconciling only whichever line ran first.
  const legacyRecommendationIds = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.recommendation_id) continue;
    const canonicalId =
      line.mode === 'new' ? (line.canonical_item_id ?? resolvedNew.get(i)) : undefined;
    const candidates =
      line.mode === 'existing'
        ? (recsByItem.get(line.inventory_item_id) ?? [])
        : canonicalId
          ? (recsByCanonical.get(canonicalId) ?? [])
          : [];
    const available = candidates.find(
      (recommendation) =>
        !explicitRecommendationIds.has(recommendation.id) &&
        !legacyRecommendationIds.has(recommendation.id),
    );
    if (available) {
      legacyRecommendationIds.add(available.id);
      lineRecommendations.set(i, available);
      continue;
    }
    if (candidates.some((recommendation) => explicitRecommendationIds.has(recommendation.id))) {
      throw new Error('invalid: delivery line collides with an explicitly selected delivery');
    }
  }

  let receivedMatched = 0;
  const pricedLines: { inventoryItemId: string; unitPrice: number | null }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const rec = lineRecommendations.get(i);
    if (rec) {
      const expected = rec.expected_qty ?? line.quantity;
      const { status } = reconcileReceipt(expected, line.quantity);
      const { data: itemId, error } = await sb.rpc('receive_matched_delivery', {
        p_rec: rec.id,
        p_quantity: line.quantity,
        p_item: line.mode === 'existing' ? line.inventory_item_id : null,
        p_canonical: line.mode === 'new' ? (line.canonical_item_id ?? resolvedNew.get(i)) : null,
        p_name: line.mode === 'new' ? line.display_name : null,
        p_zone: line.mode === 'new' ? (line.zone_id ?? null) : null,
        p_stage_receiving: args.stageAllInReceiving ?? false,
        p_proof: { ...args.proof, ref_id: args.proof.ref_id ?? null },
        p_invoice: args.invoiceId ?? null,
        p_expected_qty: expected,
        p_reconcile_status: status,
      });
      if (error) throw new Error(error.message);
      if (typeof itemId !== 'string') throw new Error('Receiving did not return a stock item');
      pricedLines.push({ inventoryItemId: itemId, unitPrice: line.unit_price ?? null });
      receivedMatched += 1;
      continue;
    }
    let itemId: string;
    let canonicalId: string | null = null;

    if (line.mode === 'existing') {
      const meta = existingMeta.get(line.inventory_item_id);
      if (args.stageAllInReceiving && meta?.canonicalId) {
        // Restage into Receiving: roomless vendor_delivery create find-or-creates
        // this canonical's row in the Receiving room.
        canonicalId = meta.canonicalId;
        itemId = await createInventoryItem(sb, {
          canonicalItemId: meta.canonicalId,
          displayName: meta.name,
          initialQuantity: 0,
          source: 'vendor_delivery',
          zoneId: meta.zoneId,
        });
      } else {
        itemId = line.inventory_item_id;
      }
    } else {
      canonicalId = line.canonical_item_id ?? resolvedNew.get(i)!;
      itemId = await createInventoryItem(sb, {
        canonicalItemId: canonicalId,
        displayName: line.display_name,
        initialQuantity: 0,
        source: 'vendor_delivery', // roomless → DB routes to Receiving
        zoneId: line.zone_id ?? null,
      });
    }

    await applyInventoryChange(sb, {
      itemId,
      delta: line.quantity,
      source: 'vendor_delivery',
      proof: args.proof,
    });
    pricedLines.push({ inventoryItemId: itemId, unitPrice: line.unit_price ?? null });
  }

  return { unmatched: [], linesApplied: lines.length, receivedMatched, pricedLines };
}
