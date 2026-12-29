export type UserRole = 'owner' | 'manager' | 'staff';

/**
 * Whether the numeric `quantity` is a trustworthy count. `low` means the model
 * could not tally reliably (it gave no explicit count, or its enumeration
 * disagreed with the number) — the count is a best guess and the change should
 * be reviewed rather than trusted. Set by `resolveCount` (apps/web/lib/vision/count.ts);
 * never a silent default-to-1 (which historically masked a failed count as a
 * confident "1").
 */
export type CountConfidence = 'high' | 'low';

// ─── Verdict layer & price intelligence (spec 04) ───────────────────────────

/**
 * The single deterministic decision shown on a Buy Tab card (spec 04 §4.2).
 * Resolved in TypeScript from engine state — never decided by a model.
 */
export type Verdict =
  'BUY_NOW' | 'BUY_SOON' | 'WAIT' | 'SUBSTITUTE_RECOMMENDED' | 'MANUAL_REVIEW_REQUIRED';

/**
 * How close a substitute is to the exact item (spec 04 §8.3). RISKY is
 * display-only — it can never be the recommended action (substitute hard limit).
 */
export type SubstituteTier = 'EXACT' | 'APPROVED' | 'RISKY';

/**
 * Good/Fair/Bad price context for a recommendation (spec 04 §3.3). All fields
 * are computed deterministically from price history + live cross-vendor spread.
 */
export interface PriceContext {
  label: 'GOOD' | 'FAIR' | 'BAD';
  /** Best current landed unit cost. */
  current_landed: number;
  /** 90-day volume-weighted average landed unit cost. */
  baseline_landed: number;
  /** (current - baseline) / baseline. Negative = cheaper than baseline. */
  delta_pct: number;
  /** (current - median of other live offers) / median. Null when no peers. */
  vendor_spread_pct: number | null;
  /** Data points in the baseline window. */
  sample_size: number;
  baseline_source: 'history' | 'invoice_fallback';
}
