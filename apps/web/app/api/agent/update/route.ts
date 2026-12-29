import type { NextRequest } from 'next/server';
import { fail, ok } from '@/lib/api/respond';
import { authenticateAgent } from '@/lib/agent/auth';
import { agentUpdateRequiredResponse } from '@/lib/agent/auth-errors';
import { logger } from '@/lib/logger';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

/**
 * GET /api/agent/update — the retired standalone Camera Helper's update check.
 *
 * Desktop is the only way a current Helper ships; no standalone release is
 * published any more, so this always answers "no release". Installed
 * standalone Helpers still poll it, so the answer keeps their contract:
 * `{ ok: true, data: { available: false } }` (their updater reads it as up to
 * date), and the same authentication — an operational version below the server
 * minimum still gets `helper_update_required`, an auth-store outage stays a
 * retryable 503, and an unlinked Helper is rate-limited per IP.
 */
export async function GET(req: NextRequest) {
  let auth;
  try {
    auth = await authenticateAgent(req);
  } catch (error) {
    const updateRequired = agentUpdateRequiredResponse(error);
    if (updateRequired) return updateRequired;
    logger.error('camera helper update authentication failed', { error });
    return fail('Update check is temporarily unavailable.', 503, 'auth_store_unavailable');
  }
  if (!auth) {
    const limited = await checkRateLimit(rateLimiters.standard, `update-check:${getClientIp(req)}`);
    if (limited) return limited;
  }
  return ok({ available: false as const });
}
