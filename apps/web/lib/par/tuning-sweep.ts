/**
 * Par self-tuning sweep (Location System v2 §4.3 / Stage 9). For items that
 * already have a par (benchmark), observe recent burn and PROPOSE a converged par
 * via proposeTunedPar — Mate never silently rewrites a par. Complements the buy
 * engine's urgency sweep, which seeds an initial threshold for items with NO par;
 * this one refines items that already have one.
 *
 * The proposal-building core is pure (testable without a DB); runParTuning loads
 * the rows and writes proposals through the existing propose_reorder_threshold RPC.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import { analyzeConsumption, type ConsumptionMetadata } from '@/lib/buy-agent/consumption-coverage';
import { proposeTunedPar } from './self-tuning';

export interface TuneItem {
  id: string;
  reorderPoint: number;
}

/**
 * One use of stock: eligible consumption only (PM-551), so a move between rooms,
 * an undone change or a correction never reaches the burn.
 */
export interface TuneChange {
  usage?: ConsumptionMetadata;
  itemId: string;
  quantityDelta: number;
  createdAt: string;
}

export interface TuneConfig {
  daysOfSupply: number;
  buffer: number;
  windowDays: number;
  /** Minimum consumption events before tuning — below this the signal is noise. */
  minEvents: number;
}

export interface TuneProposalRow {
  itemId: string;
  suggested: number;
  basis: {
    observedBurnPerDay: number;
    sampleDays: number;
    confidence: string;
    daysOfSupply: number;
    source: string;
  };
}

export const DEFAULT_TUNE_CONFIG: TuneConfig = {
  daysOfSupply: 14,
  buffer: 0.1,
  windowDays: 90,
  minEvents: 3,
};

/** Build tuned-par proposals for items whose observed burn meaningfully diverges. */
export function buildTuneProposals(
  items: TuneItem[],
  changes: TuneChange[],
  nowMs: number,
  config: TuneConfig,
  skip: Set<string>,
): TuneProposalRow[] {
  const windowMs = config.windowDays * 86_400_000;
  const byItem = new Map<string, TuneChange[]>();
  for (const ch of changes) {
    if (nowMs - Date.parse(ch.createdAt) > windowMs) continue;
    const list = byItem.get(ch.itemId) ?? [];
    list.push(ch);
    byItem.set(ch.itemId, list);
  }

  const out: TuneProposalRow[] = [];
  for (const item of items) {
    if (skip.has(item.id)) continue;
    const events = byItem.get(item.id) ?? [];
    if (events.length < config.minEvents) continue;

    const observed = events.some((e) => e.usage)
      ? analyzeConsumption(
          events.map((e) => ({
            quantityDelta: e.quantityDelta,
            createdAt: new Date(e.createdAt),
            usage: e.usage,
          })),
        )
      : null;
    if (observed?.unitsPerDay === null) continue;
    const totalConsumed = events.reduce((s, c) => s + Math.abs(c.quantityDelta), 0);
    const observedBurnPerDay = observed?.unitsPerDay ?? totalConsumed / config.windowDays;
    const earliest = Math.min(...events.map((c) => Date.parse(c.createdAt)));
    const sampleDays =
      observed?.coveredDays ??
      Math.min(config.windowDays, Math.max(1, Math.round((nowMs - earliest) / 86_400_000)));

    const proposal = proposeTunedPar({
      benchmarkPar: item.reorderPoint,
      observedDailyBurn: observedBurnPerDay,
      daysOfSupply: config.daysOfSupply,
      buffer: config.buffer,
      packSize: 1,
      sampleDays,
    });
    if (!proposal.shouldPropose) continue;

    out.push({
      itemId: item.id,
      suggested: proposal.suggestedPar,
      basis: {
        observedBurnPerDay: Math.round(observedBurnPerDay * 100) / 100,
        sampleDays,
        confidence: proposal.confidence,
        daysOfSupply: config.daysOfSupply,
        source: 'self-tuning',
      },
    });
  }
  return out;
}

interface TuneResult {
  /** Proposals successfully written. */
  proposals: number;
  /** Proposal writes that failed (e.g. the item was concurrently removed). */
  failed: number;
}

/** Run the tuning sweep for one org: load rows, build proposals, persist them. */
export async function runParTuning(
  sb: Pick<SupabaseClient, 'from' | 'rpc'>,
  orgId: string,
  nowMs: number,
  config: TuneConfig = DEFAULT_TUNE_CONFIG,
): Promise<TuneResult> {
  const windowStart = new Date(nowMs - config.windowDays * 86_400_000).toISOString();

  const [{ data: itemRows }, consumption, { data: pending }] = await Promise.all([
    sb
      .from('inventory_items')
      .select('id, reorder_point')
      .eq('organization_id', orgId)
      .is('removed_at', null)
      .not('reorder_point', 'is', null),
    // The one consumption definition (PM-551): no moves, undone changes or corrections.
    loadEligibleConsumption(sb, orgId, {
      since: windowStart,
      until: new Date(nowMs).toISOString(),
    }),
    sb
      .from('reorder_threshold_proposals')
      .select('inventory_item_id')
      .eq('organization_id', orgId)
      .eq('status', 'pending'),
  ]);

  const items: TuneItem[] = (itemRows ?? [])
    .filter((i): i is { id: string; reorder_point: number } => i.reorder_point != null)
    .map((i) => ({ id: i.id, reorderPoint: i.reorder_point }));
  const changes: TuneChange[] = [...consumption].flatMap(([itemId, uses]) =>
    uses.map((use) => ({
      itemId,
      quantityDelta: use.quantityDelta,
      createdAt: use.createdAt.toISOString(),
      usage: use.usage,
    })),
  );
  const skip = new Set((pending ?? []).map((p) => p.inventory_item_id as string));

  const proposals = buildTuneProposals(items, changes, nowMs, config, skip);

  const results = await Promise.all(
    proposals.map(
      (p) =>
        sb.rpc('propose_reorder_threshold', {
          p_item: p.itemId,
          p_suggested: p.suggested,
          p_basis: p.basis,
        } as never) as unknown as Promise<{ error: unknown }>,
    ),
  );

  // Count only writes that actually landed; a failed write (e.g. the item was
  // concurrently removed) must not read as a successful proposal.
  const failed = results.filter((r) => r?.error != null).length;
  return { proposals: results.length - failed, failed };
}
