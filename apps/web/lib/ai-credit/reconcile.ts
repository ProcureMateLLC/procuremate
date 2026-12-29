import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { logger } from '@/lib/logger';
import { grantPurchasedCredit } from './grant';
import { readCreditSession, type CreditSessionInput } from './session';

type ServiceClient = SupabaseClient<Database>;

/** The slice of the Stripe SDK this sweep uses, so it can be tested without one. */
interface StripeLike {
  checkout: {
    sessions: {
      list(params: {
        limit: number;
        created: { gte: number };
        starting_after?: string;
      }): Promise<{ data: (CreditSessionInput & { id: string })[]; has_more: boolean }>;
    };
  };
}

export interface SweepResult {
  scanned: number;
  granted: number;
  alreadyGranted: number;
  pending: number;
  invalid: number;
  failed: number;
  /** True when the page cap stopped the sweep before Stripe ran out of pages. */
  truncated: boolean;
}

const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_LOOKBACK_DAYS = 30;

/**
 * Grant AI credit for Checkout sessions that were paid but never granted.
 *
 * The two inline grant paths (the `checkout.session.completed` webhook and the
 * checkout return URL) are both best-effort: webhook delivery can fail for a
 * long time — the production endpoint has been rejecting every delivery with a
 * signature error since 2026-06-10 — and the return URL only runs if the
 * customer's browser actually comes back. When both miss, the customer has been
 * charged and holds nothing, and nothing else notices.
 *
 * This is grant-only by construction. It never revokes credit and never writes
 * anything derived from a local balance, so it cannot turn a Stripe hiccup into
 * a customer losing what they paid for.
 *
 * Idempotency is the UNIQUE constraint on `stripe_session_id`, the same
 * mechanism the two inline paths rely on — so this can re-examine a session any
 * number of times, and a session already granted simply reports as such.
 */
export async function sweepUngrantedCredit(
  sb: ServiceClient,
  stripe: StripeLike,
  opts: { now?: number; lookbackDays?: number; maxPages?: number } = {},
): Promise<SweepResult> {
  const now = opts.now ?? Date.now();
  const lookbackDays = opts.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const gte = Math.floor(now / 1000) - lookbackDays * 86_400;

  const result: SweepResult = {
    scanned: 0,
    granted: 0,
    alreadyGranted: 0,
    pending: 0,
    invalid: 0,
    failed: 0,
    truncated: false,
  };

  let startingAfter: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    let batch;
    try {
      batch = await stripe.checkout.sessions.list({
        limit: PAGE_SIZE,
        created: { gte },
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
    } catch (err) {
      // A cron needs a result it can report, not an exception that fails the
      // job and hides which page died.
      logger.error('ai credit sweep: listing checkout sessions failed', {
        subsystem: 'web:ai-credit',
        page,
        error: err instanceof Error ? err.message : String(err),
      });
      result.failed++;
      return result;
    }

    for (const cs of batch.data) {
      result.scanned++;
      const verdict = readCreditSession(cs);

      if (verdict.kind === 'not_credit') continue;
      if (verdict.kind === 'pending') {
        result.pending++;
        continue;
      }
      if (verdict.kind === 'invalid') {
        // Paid, ours, and unusable. Nobody can fix this automatically, so it has
        // to be loud: a customer is owed credit that no code path will deliver.
        result.invalid++;
        logger.error('ai credit sweep: paid session has unusable metadata', {
          subsystem: 'web:ai-credit',
          sessionId: cs.id,
          reason: verdict.reason,
        });
        continue;
      }

      try {
        const grant = await grantPurchasedCredit(sb, {
          orgId: verdict.orgId,
          amountMicros: verdict.amountMicros,
          stripeSessionId: cs.id,
        });
        if (grant.granted) {
          result.granted++;
          // The interesting outcome: this credit would not exist otherwise.
          logger.warn('ai credit sweep: granted credit the inline paths missed', {
            subsystem: 'web:ai-credit',
            sessionId: cs.id,
            orgId: verdict.orgId,
            amountMicros: verdict.amountMicros,
          });
        } else if (grant.alreadyGranted) {
          result.alreadyGranted++;
        }
      } catch (err) {
        // One bad session must not strand the ones behind it.
        result.failed++;
        logger.error('ai credit sweep: grant failed', {
          subsystem: 'web:ai-credit',
          sessionId: cs.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!batch.has_more) return result;
    startingAfter = batch.data.at(-1)?.id;
    if (!startingAfter) return result;
  }

  // Hit the cap with pages still outstanding. Say so — a silent stop here reads
  // as "everything is reconciled" when the oldest sessions were never examined.
  result.truncated = true;
  logger.warn('ai credit sweep: stopped at the page cap with more sessions outstanding', {
    subsystem: 'web:ai-credit',
    maxPages,
    scanned: result.scanned,
  });
  return result;
}
