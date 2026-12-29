import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { logger } from '@/lib/logger';
import { buildCreditState, DEFAULT_INCLUDED_MICROS, type CreditState } from './balance';

type AnyClient = SupabaseClient<Database>;

export interface KindSpend {
  kind: string;
  costMicros: number;
  calls: number;
}

class CreditStateReadError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'CreditStateReadError';
  }
}

/** Monitoring must distinguish a failed ledger read from a real available balance. */
export async function loadCreditStateStrict(
  sb: Pick<AnyClient, 'rpc'>,
  orgId: string,
): Promise<CreditState> {
  const { data, error } = await sb.rpc('ai_credit_state', { p_org: orgId });
  const row = Array.isArray(data) ? data[0] : data;
  if (error || !row) throw new CreditStateReadError(error?.message ?? 'no row', error?.code);
  return buildCreditState({
    includedMicros: row.included_micros ?? DEFAULT_INCLUDED_MICROS,
    includedUsedMicros: row.included_used_micros,
    purchasedGrantedMicros: row.purchased_granted_micros,
    purchasedSpentMicros: row.purchased_spent_micros,
  });
}

/**
 * The ONE read seam for AI credit. The app-shell threshold banner, /settings,
 * /settings/ai-usage, and the gate all call this — no surface computes its own
 * numbers, so two surfaces showing the same fact cannot disagree.
 *
 * On failure it returns a fully-stocked state rather than throwing. A metering
 * read that errors must not take the whole app down, and must not accidentally
 * lock an org out of AI it has already paid for; the gate fails open, spend is
 * still recorded, and the next successful read corrects the display.
 */
export async function loadCreditState(
  sb: Pick<AnyClient, 'rpc'>,
  orgId: string,
): Promise<CreditState> {
  const fullyStocked = (): CreditState =>
    buildCreditState({
      includedMicros: DEFAULT_INCLUDED_MICROS,
      includedUsedMicros: 0,
      purchasedGrantedMicros: 0,
      purchasedSpentMicros: 0,
    });

  try {
    return await loadCreditStateStrict(sb, orgId);
  } catch (e) {
    if (e instanceof CreditStateReadError) {
      // ERROR, not warn: failing open means EVERY org is unmetered until this
      // is fixed, and the synthetic value ($10.00 / 0% used) is indistinguishable
      // from a genuinely fresh month. A warn would never be noticed.
      logger.error('ai_credit_state read failed; failing open — AI is unmetered', {
        subsystem: 'web:ai-credit',
        orgId,
        error: e.message,
      });
      return fullyStocked();
    }

    // Catches a THROW, not just an `error` field. Without this a transport
    // failure propagates into the caller — which, for a cron sweep, silently
    // skipped every org rather than failing open as this function promises.
    logger.error('ai_credit_state threw; failing open — AI is unmetered', {
      subsystem: 'web:ai-credit',
      orgId,
      error: e instanceof Error ? e.message : String(e),
    });
    return fullyStocked();
  }
}

/** Per-subsystem spend for the current UTC month — the "where did my $10 go"
 *  breakdown on /settings/ai-usage. */
export async function loadSpendByKind(sb: AnyClient, orgId: string): Promise<KindSpend[]> {
  try {
    const { data, error } = await sb.rpc('ai_spend_by_kind', { p_org: orgId });
    if (error || !data) {
      logger.warn('ai_spend_by_kind read failed', {
        subsystem: 'web:ai-credit',
        orgId,
        error: error?.message ?? 'no rows',
      });
      return [];
    }
    return data.map((r) => ({
      kind: r.kind ?? 'other',
      costMicros: r.cost_micros ?? 0,
      calls: r.calls ?? 0,
    }));
  } catch (e) {
    // A breakdown is cosmetic; never let it take down the page it decorates.
    logger.warn('ai_spend_by_kind threw', {
      subsystem: 'web:ai-credit',
      orgId,
      error: e instanceof Error ? e.message : String(e),
    });
    return [];
  }
}
