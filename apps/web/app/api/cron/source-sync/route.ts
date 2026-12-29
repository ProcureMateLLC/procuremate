import type { NextRequest } from 'next/server';
import { requireCronSecret } from '@/lib/api/cron-auth';
import { fail, ok } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { gmailCaptureAvailable, gmailConfig } from '@/lib/mailbox/gmail/config';
import { dueGmailSources, runGmailSource } from '@/lib/mailbox/gmail/sync-store';
import { cloverCaptureAvailable, cloverConfig } from '@/lib/pos/clover/config';
import { dueCloverSources, runCloverSource } from '@/lib/pos/clover/sync-store';
import { squareCaptureAvailable, squareConfig } from '@/lib/pos/square/config';
import { dueSquareSources, runSquareSource } from '@/lib/pos/square/sync-store';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;
/** Existing cron authentication/infrastructure. Registration/activation is a
 * separate deployment decision; no provider work occurs while the flag is off. */
export async function GET(request: NextRequest) {
  const unauthorized = requireCronSecret(request);
  if (unauthorized) return unauthorized;
  const limited = await checkRateLimit(rateLimiters.webhook, `source-sync:${getClientIp(request)}`);
  if (limited) return limited;
  const gmail = gmailCaptureAvailable(),
    clover = cloverCaptureAvailable(),
    square = squareCaptureAvailable();
  if (!gmail && !clover && !square) return ok({ state: 'inactive', processed: 0 });
  try {
    const sb = createServiceRoleClient();
    // Independent bounded providers share the existing scheduler. At most one
    // page/hint per provider; neither provider's backlog starves the other.
    const jobs: Promise<{ state: string }>[] = [];
    if (square)
      jobs.push(
        (async () => {
          const ids = await dueSquareSources(sb);
          return ids[0] ? runSquareSource(sb, ids[0], squareConfig()) : { state: 'idle' };
        })(),
      );
    if (clover)
      jobs.push(
        (async () => {
          const ids = await dueCloverSources(sb);
          return ids[0] ? runCloverSource(sb, ids[0], cloverConfig()) : { state: 'idle' };
        })(),
      );
    if (gmail)
      jobs.push(
        (async () => {
          const ids = await dueGmailSources(sb);
          return ids[0] ? runGmailSource(sb, ids[0], gmailConfig()) : { state: 'idle' };
        })(),
      );
    // Each provider has its own durable budget/lease. A failure neither cancels
    // its neighbor nor serially adds another provider's HTTP timeout budget.
    const settled = await Promise.allSettled(jobs);
    if (settled.some((r) => r.status === 'rejected'))
      return fail(
        'A source synchronization failed. Check its recorded recovery status.',
        503,
        'unavailable',
      );
    const results = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    return ok({
      state: results.at(-1)?.state ?? 'idle',
      processed: results.filter((r) => r.state !== 'busy' && r.state !== 'idle').length,
    });
  } catch {
    return fail(
      'Source synchronization failed. Its durable status records recovery.',
      503,
      'unavailable',
    );
  }
}
