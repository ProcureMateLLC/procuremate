/**
 * Target-level suggestions (`reorder_threshold_proposals`) — the par-tuning
 * proposals the daily sweeps raise, and the one seam that decides them.
 *
 * Accepting sets `inventory_items.reorder_point` to a final value; rejecting is
 * a status flip. Both are `security definer` RPCs gated on `settings.write`
 * (staff lost that capability in 20260728012910), and both used to be called
 * inline from their routes. They live here so the HTTP routes
 * (POST /api/reorder-proposals/[id]/accept|reject) and Argus's confirm run the
 * SAME call — there is exactly one implementation of "decide a proposal".
 *
 * Deliberately NOT here: input validation. Both callers already parse the id
 * and the final value with Zod before they get this far, and a second,
 * differently-worded rejection is how two surfaces start disagreeing about what
 * a valid target is.
 *
 * Neither write spends anything. A target level decides when an item counts as
 * low (strictly below it — PM-432), and it is the par the reorder engine sizes
 * Buy board and Move tab suggestions against, so accepting one can change what
 * those surfaces suggest. Nothing is ordered and no count changes.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { DEFAULT_TUNE_CONFIG } from './tuning-sweep';

type Sb = SupabaseClient<Database>;

/**
 * A refusal an RPC authored, carried verbatim so each caller can map it its own
 * way: the routes hand the message to `fromRpcError` (403/404/422), the chat
 * confirm hands it to `refusalToToolError`. Mirrors RecommendationCommandError.
 */
export class ThresholdProposalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ThresholdProposalError';
  }
}

/**
 * Two producers write a proposal, and they record different evidence:
 * `lib/buy-agent/engine.ts` seeds a first target from burn rate × vendor lead
 * time, and `lib/par/tuning-sweep.ts` re-sizes an existing one from observed
 * burn over a window. A reader that asserts one shape silently mislabels the
 * other, so the shape is discriminated and an unrecognised basis says so.
 */
export type ThresholdBasis =
  | { kind: 'burn-rate'; burnRatePerDay: number | null; leadDays: number; source: string }
  | {
      kind: 'self-tuning';
      observedBurnPerDay: number;
      sampleDays: number;
      confidence: string;
      daysOfSupply: number;
      source: string;
    }
  | { kind: 'unknown'; source: string | null };

export interface PendingThresholdProposal {
  id: string;
  inventoryItemId: string;
  itemName: string;
  /** A target is per room, so the room is what tells two rows of one product apart. */
  roomName: string | null;
  suggestedValue: number;
  /** The par on the row today. null or 0 both mean "no target here" (PM-432). */
  currentTarget: number | null;
  basis: ThresholdBasis;
  /** One plain sentence naming the evidence — the same line the modal shows. */
  reason: string;
  proposedAt: string;
}

/** The most proposals one read hands back; the Inventory tab lists them all. */
const MAX_PROPOSALS = 50;

/**
 * `!inner` so the removed-row filter below drops the proposal rather than
 * nulling its embed: the Inventory tab builds its rows from live stock only, so
 * a suggestion on a soft-removed row is one that tab never shows.
 */
const SELECT_PROPOSAL =
  'id, inventory_item_id, suggested_value, basis, proposed_at, inventory_items!inner(display_name, reorder_point, removed_at, rooms(name))';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** PostgREST returns a to-one embed as an object or a one-element array. */
function firstEmbed(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) return isRecord(value[0]) ? value[0] : null;
  return isRecord(value) ? value : null;
}

/** Read a stored `basis` as whichever shape it actually is. */
export function parseThresholdBasis(raw: unknown): ThresholdBasis {
  if (!isRecord(raw)) return { kind: 'unknown', source: null };
  const source = typeof raw.source === 'string' ? raw.source : null;
  const leadDays = numberOrNull(raw.leadDays);
  if (leadDays !== null && 'burnRatePerDay' in raw) {
    return {
      kind: 'burn-rate',
      burnRatePerDay: numberOrNull(raw.burnRatePerDay),
      leadDays,
      source: source ?? 'engine',
    };
  }
  const observedBurnPerDay = numberOrNull(raw.observedBurnPerDay);
  const sampleDays = numberOrNull(raw.sampleDays);
  const daysOfSupply = numberOrNull(raw.daysOfSupply);
  if (observedBurnPerDay !== null && sampleDays !== null && daysOfSupply !== null) {
    return {
      kind: 'self-tuning',
      observedBurnPerDay,
      sampleDays,
      confidence: typeof raw.confidence === 'string' ? raw.confidence : 'unstated',
      daysOfSupply,
      source: source ?? 'self-tuning',
    };
  }
  return { kind: 'unknown', source };
}

/**
 * What the par-tuning sweep (`lib/par/tuning-sweep.ts` → `proposeTunedPar`)
 * actually measured, which is easy to misstate in two ways:
 *
 * - `observedBurnPerDay` is everything used in the sweep's whole look-back
 *   window divided by that window, while `sampleDays` is only how far back the
 *   earliest usage in it sits. "X a day over sampleDays days" reads the average
 *   against the wrong span — 45 used in the last 7 days is ~6.4 a day, not 0.5.
 * - The suggestion is not "daysOfSupply days of supply". It blends the current
 *   target with that observed level, leaning further toward usage the longer
 *   the sample, so it only moves PART of the way.
 *
 * The window is not stored on the basis, so it comes from the sweep's own
 * config — the one the cron runs with — rather than a second copy of 90.
 */
function describeSelfTuningBasis(basis: Extract<ThresholdBasis, { kind: 'self-tuning' }>): string {
  const window = DEFAULT_TUNE_CONFIG.windowDays;
  const recorded =
    basis.sampleDays < window ? `, all of it recorded in the last ${basis.sampleDays} days` : '';
  return `About ${basis.observedBurnPerDay} used a day (the last ${window} days’ usage averaged per day${recorded}), so the target moves part of the way from where it is toward ${basis.daysOfSupply} days of supply at that rate (${basis.confidence} confidence)`;
}

/**
 * The provenance sentence. The burn-rate wording is the Inventory modal's, word
 * for word (`components/inventory/reorder-proposal-modal.tsx`), so the card and
 * the modal justify the same number the same way.
 */
export function describeThresholdBasis(basis: ThresholdBasis): string {
  switch (basis.kind) {
    case 'burn-rate':
      return basis.burnRatePerDay != null && basis.burnRatePerDay > 0
        ? `Based on ${basis.burnRatePerDay.toFixed(2)} units/day × ${basis.leadDays}-day lead time + 50% safety buffer`
        : `Based on ${basis.leadDays}-day lead time (not enough usage history for burn rate)`;
    case 'self-tuning':
      return describeSelfTuningBasis(basis);
    case 'unknown':
      return 'No reason was recorded with this suggestion';
  }
}

interface ProposalRow {
  id: string;
  inventory_item_id: string;
  suggested_value: number;
  basis: unknown;
  proposed_at: string;
  inventory_items: unknown;
}

/**
 * Pending target-level suggestions for an org — the rows the Inventory
 * "suggestions" tab lists, newest first: pending, and on a stock row that has
 * not been removed. `proposalId` narrows to one WITHOUT loosening any of those
 * filters, so grounding a single card can never reach another org's row, one
 * that was already decided, or one whose stock row is gone — the read, the
 * card, and the confirm's re-read all see what the tab sees.
 */
export async function listPendingThresholdProposals(
  sb: Sb,
  organizationId: string,
  opts: { proposalId?: string; limit?: number } = {},
): Promise<PendingThresholdProposal[]> {
  let query = sb
    .from('reorder_threshold_proposals')
    .select(SELECT_PROPOSAL)
    .eq('organization_id', organizationId)
    .eq('status', 'pending')
    .is('inventory_items.removed_at', null);
  if (opts.proposalId) query = query.eq('id', opts.proposalId);
  const { data, error } = await query
    .order('proposed_at', { ascending: false })
    .limit(Math.min(opts.limit ?? MAX_PROPOSALS, MAX_PROPOSALS));
  if (error) throw new Error(error.message);

  return ((data ?? []) as unknown as ProposalRow[]).map((row) => {
    const item = firstEmbed(row.inventory_items);
    const room = firstEmbed(item?.rooms);
    const basis = parseThresholdBasis(row.basis);
    return {
      id: row.id,
      inventoryItemId: row.inventory_item_id,
      itemName: typeof item?.display_name === 'string' ? item.display_name : '—',
      roomName: typeof room?.name === 'string' ? room.name : null,
      suggestedValue: row.suggested_value,
      currentTarget: numberOrNull(item?.reorder_point),
      basis,
      reason: describeThresholdBasis(basis),
      proposedAt: row.proposed_at,
    };
  });
}

/**
 * Accept: set the item's target to `finalValue` and mark the proposal accepted,
 * in one transaction inside the RPC. The RPC is the org and status guard —
 * a proposal that is not this org's, or no longer pending, refuses there.
 */
export async function acceptThresholdProposal(
  sb: Sb,
  input: { proposalId: string; finalValue: number },
): Promise<void> {
  const { error } = await sb.rpc('confirm_reorder_threshold', {
    p_proposal: input.proposalId,
    p_final: input.finalValue,
  });
  if (error) throw new ThresholdProposalError(error.message);
}

/** Reject: a status flip. The item's target is left exactly as it is. */
export async function rejectThresholdProposal(
  sb: Sb,
  input: { proposalId: string },
): Promise<void> {
  const { error } = await sb.rpc('reject_reorder_threshold', { p_proposal: input.proposalId });
  if (error) throw new ThresholdProposalError(error.message);
}
