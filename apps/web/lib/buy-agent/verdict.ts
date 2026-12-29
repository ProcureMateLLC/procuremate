/**
 * Verdict layer — deterministic verdict resolver (spec 04 §4.2).
 *
 * Pure, no I/O, no model. Maps existing engine state to ONE verdict per
 * recommendation via a first-match-wins rule table. Guards (1)–(2) enforce the
 * inherited 01 §6 Hard Limits and always win: a frozen/conflicted count, an
 * unresolved low/medium-confidence vision flag, or a stockout no valid-priced
 * vendor can beat all force MANUAL_REVIEW_REQUIRED. The resolver can never emit
 * an action that violates a Hard Limit; when in doubt it escalates to review.
 *
 * Substitute hard limit (01 §3.3/§6, spec §4.2): a RISKY tier is NEVER the
 * recommended action — only EXACT or APPROVED may back SUBSTITUTE_RECOMMENDED.
 */
import type { SubstituteTier, Verdict } from '@procuremate/shared-types';

export interface VerdictInput {
  /** Item's count is conflict-frozen (inventory_items.urgency_frozen). */
  conflictFrozen: boolean;
  /** An unresolved below-threshold vision detection exists for this item. */
  hasUnresolvedVisionFlag: boolean;
  /** At least one vendor with valid (verified/cached) pricing exists. */
  hasValidPricing: boolean;
  /** Projected days until stockout, or null when not imminent / unknown. */
  daysUntilStockout: number | null;
  /** Fastest lead time (days) among valid-priced vendors, or null if unknown. */
  fastestVendorLeadDays: number | null;
  /** Extra days added to lead time for the BUY_NOW window. */
  safetyBufferDays: number;
  /** Recommendation kind from the engine. */
  kind: 'exact_match' | 'equivalent' | 'pack_size';
  /** Substitute closeness tier; only EXACT/APPROVED can be an action. */
  substituteTier: SubstituteTier | null;
  /** Estimated annual savings — a substitute must be cost-justified (> 0). */
  estAnnualSavings: number | null;
  /** Item is at or below its reorder threshold. */
  atOrBelowThreshold: boolean;
  /** Price-context label, when computed. */
  priceLabel: 'GOOD' | 'FAIR' | 'BAD' | null;
  /** OPPORTUNISTIC_BUY_ENABLED — gates rule 6. */
  opportunisticEnabled: boolean;
}

export interface VerdictResult {
  verdict: Verdict;
  /** Carried through for display; null for same-product recs with no substitute. */
  substituteTier: SubstituteTier | null;
  /** True when the verdict came from the gated opportunistic rule (rule 6). */
  isOpportunistic: boolean;
  /** Machine-readable rule id that fired — drives the reason string + telemetry. */
  rule:
    | 'conflict_frozen'
    | 'vision_flag'
    | 'cannot_deliver'
    | 'no_pricing'
    | 'buy_now'
    | 'substitute'
    | 'buy_soon_threshold'
    | 'buy_soon_opportunistic'
    | 'wait';
}

/** A substitute may only be the action when it is EXACT or APPROVED. */
function isActionableSubstitute(tier: SubstituteTier | null): boolean {
  return tier === 'EXACT' || tier === 'APPROVED';
}

/**
 * Resolve the verdict. Rules are evaluated in order; the first match wins.
 * See spec 04 §4.2 for the canonical rule table.
 */
export function resolveVerdict(input: VerdictInput): VerdictResult {
  const base = { substituteTier: input.substituteTier, isOpportunistic: false };

  // ── Guard 1 — Hard Limit: never act on a conflicted/uncertain count ──────
  if (input.conflictFrozen) {
    return { ...base, verdict: 'MANUAL_REVIEW_REQUIRED', rule: 'conflict_frozen' };
  }
  if (input.hasUnresolvedVisionFlag) {
    return { ...base, verdict: 'MANUAL_REVIEW_REQUIRED', rule: 'vision_flag' };
  }

  // ── Guard 2 — Hard Limit: never recommend a vendor that misses stockout ──
  // No valid pricing at all → a human must source it.
  if (!input.hasValidPricing) {
    return { ...base, verdict: 'MANUAL_REVIEW_REQUIRED', rule: 'no_pricing' };
  }
  // Stockout is imminent AND even the fastest valid-priced vendor can't arrive
  // before the item runs out (lead >= days remaining) → review (expedite/sub).
  if (input.daysUntilStockout != null) {
    const fastest = input.fastestVendorLeadDays;
    const canDeliver = fastest != null && fastest < input.daysUntilStockout;
    if (!canDeliver) {
      return { ...base, verdict: 'MANUAL_REVIEW_REQUIRED', rule: 'cannot_deliver' };
    }
  }

  // ── Rule 3 — BUY_NOW: stockout imminent but a vendor can still make it ───
  if (input.daysUntilStockout != null) {
    const window = (input.fastestVendorLeadDays ?? 0) + input.safetyBufferDays;
    if (input.daysUntilStockout <= window) {
      return { ...base, verdict: 'BUY_NOW', rule: 'buy_now' };
    }
  }

  // ── Rule 4 — SUBSTITUTE_RECOMMENDED: exact over-priced, approved sub wins ─
  // The engine only emits an 'equivalent' rec when the exact item found no
  // savings (effectively unavailable/over-priced). Enforce the substitute hard
  // limit in code: a RISKY tier can never be the action.
  if (
    input.kind === 'equivalent' &&
    isActionableSubstitute(input.substituteTier) &&
    (input.estAnnualSavings ?? 0) > 0
  ) {
    return { ...base, verdict: 'SUBSTITUTE_RECOMMENDED', rule: 'substitute' };
  }

  // ── Rule 5 — BUY_SOON: at/below reorder threshold, stockout not imminent ─
  if (input.atOrBelowThreshold) {
    return { ...base, verdict: 'BUY_SOON', rule: 'buy_soon_threshold' };
  }

  // ── Rule 6 — BUY_SOON (opportunistic): well-stocked but a GOOD price ─────
  // GATED — only fires when the opportunistic module is enabled.
  if (input.opportunisticEnabled && !input.atOrBelowThreshold && input.priceLabel === 'GOOD') {
    return {
      ...base,
      verdict: 'BUY_SOON',
      isOpportunistic: true,
      rule: 'buy_soon_opportunistic',
    };
  }

  // ── Rule 7 — WAIT: none of the above ─────────────────────────────────────
  return { ...base, verdict: 'WAIT', rule: 'wait' };
}

/**
 * Map an engine recommendation kind to a default substitute tier. The engine has
 * no approved-substitutes table yet, so equivalents are treated as APPROVED
 * (equivalent-research already validates medical NDC/ingredient equivalence);
 * same-product recs are EXACT. RISKY is reserved for display-only suggestions and
 * is never produced as an action here.
 */
export function defaultSubstituteTier(
  kind: 'exact_match' | 'equivalent' | 'pack_size',
): SubstituteTier {
  return kind === 'equivalent' ? 'APPROVED' : 'EXACT';
}
