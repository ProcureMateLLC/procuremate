import { createServiceRoleClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';

/**
 * Hard bounces and spam complaints, enforced at the one place every email leaves
 * the building.
 *
 * The Resend webhook writes `email_suppressions`. Before this module, the daily
 * digest and the camera-offline sweep each carried their OWN copy of the check
 * and every other sender had none — billing notices, team invites, the invoice
 * issue report, the onboarding welcome — so those kept mailing addresses that
 * had already bounced or reported us as spam. Continuing to send to a complainer
 * is how a sending domain's reputation dies, and it takes every other org's
 * alerts down with it.
 *
 * Splitting the pure decision from the read keeps the interesting half testable
 * without a database.
 */

export interface SuppressionSplit {
  deliverable: string[];
  blocked: string[];
}

/**
 * Addresses arrive from Stripe customers, `users.email`, and webhook payloads
 * with no shared normalization, so every comparison goes through this.
 */
function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function isSuppressed(address: string, suppressed: ReadonlySet<string>): boolean {
  return suppressed.has(normalizeAddress(address));
}

/** Order is preserved so a caller's "first recipient" stays first. */
export function partitionSuppressed(
  recipients: string[],
  suppressed: ReadonlySet<string>,
): SuppressionSplit {
  const deliverable: string[] = [];
  const blocked: string[] = [];
  for (const address of recipients) {
    if (isSuppressed(address, suppressed)) blocked.push(address);
    else deliverable.push(address);
  }
  return { deliverable, blocked };
}

/**
 * How long a loaded set is reused before the table is read again.
 *
 * `sendEmail` calls `loadSuppressed` on EVERY message, so without this a cron
 * that mails one owner per org re-read the table once per message — and the
 * camera-offline loop sends one message per offline camera. A whole nightly
 * sweep now costs one read instead of thousands.
 *
 * 60s is chosen against what suppression is for: the list only ever grows, and
 * the cost of being a minute stale is one extra send to an address that just
 * bounced. Blocking the next hour of mail on a fresher read would be the worse
 * trade.
 */
const SUPPRESSION_TTL_MS = 60_000;

let cached: { at: number; set: Set<string> } | null = null;

/** Drops the memo. Tests only — a stale set across cases is not a real state. */
export function resetSuppressionCache(): void {
  cached = null;
}

/**
 * Suppressed addresses, normalized.
 *
 * READS THE WHOLE TABLE AND NORMALIZES IN MEMORY rather than filtering with
 * `.in('email', candidates.map(normalizeAddress))`.
 *
 * Be careful with the reason, because an earlier version of this comment got it
 * wrong and the wrong version survived a multi-agent review: the stored values
 * ARE normalized today. `/api/webhooks/resend` is the table's only writer and it
 * lowercases and trims in `normalizeRecipients` before upserting, so an exact
 * SQL match would in fact work right now.
 *
 * What is missing is any GUARANTEE of that. `email_suppressions.email` is a
 * plain `text primary key` with no lowercase constraint (migration
 * 20260722123000), so the invariant lives entirely in one function in one route.
 * A second writer — a manual insert, a bulk import, a second ESP — silently
 * breaks `.in()` matching, and the failure mode is that a hard-bounced or
 * complained address quietly keeps receiving mail, which is how a sending
 * domain's reputation dies. Normalizing both sides does not depend on that
 * invariant holding.
 *
 * The honest fix is a DB-level `check (email = lower(email))` plus a backfill,
 * which would make `.in()` correct by construction. That needs a migration and
 * so needs sign-off; until then this is the cheap, robust option, and the memo
 * above keeps it cheap.
 *
 * FAILS OPEN. If the table can't be read — no service-role env, a transient
 * outage — we return an empty set and the mail goes out. A stale send bounces
 * again and costs a little reputation; the alternative is a suppression-table
 * hiccup silently swallowing every alert in the product, which is far worse.
 */
export async function loadSuppressed(candidates: string[]): Promise<Set<string>> {
  if (candidates.length === 0) return new Set();
  if (cached && Date.now() - cached.at < SUPPRESSION_TTL_MS) return cached.set;
  try {
    const sb = createServiceRoleClient();
    const { data, error } = await sb.from('email_suppressions').select('email');
    if (error) {
      logger.warn('email suppression read failed; sending without it', { error: error.message });
      return new Set();
    }
    const set = new Set((data ?? []).map((row) => normalizeAddress(row.email)));
    // Only a SUCCESSFUL read is memoized. Caching the fail-open empty set would
    // turn a one-second outage into a minute of unsuppressed sending.
    cached = { at: Date.now(), set };
    return set;
  } catch (err) {
    logger.warn('email suppression lookup threw; sending without it', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Set();
  }
}
