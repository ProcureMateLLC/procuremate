import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok, fail, fromError, failInternal } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { pairPollSchema } from '@/lib/agent/schemas';
import { readBoundedJson } from '@/lib/api/read-bounded-body';

export const dynamic = 'force-dynamic';
const MAX_PAIR_POLL_BODY_BYTES = 4 * 1024;

export async function POST(req: NextRequest) {
  // Rate-limit before touching the body, keyed on the trusted-edge IP like
  // pair/start — keying on the client-supplied token_hash let a caller rotate
  // hashes to sidestep the limiter entirely (or burn a victim hash's quota).
  const limited = await checkRateLimit(rateLimiters.standard, `pair-poll:${getClientIp(req)}`);
  if (limited) return limited;
  try {
    const body = pairPollSchema.parse(await readBoundedJson(req, MAX_PAIR_POLL_BODY_BYTES));
    const sb = createServiceRoleClient();
    const { data, error } = await sb
      .from('agents')
      .select('organization_id')
      .eq('token_hash', body.token_hash)
      .maybeSingle();
    if (error) return failInternal(error);
    if (!data) return fail('Unknown agent', 404);
    return ok({
      claimed: data.organization_id != null,
      organization_id: data.organization_id,
    });
  } catch (e) {
    return fromError(e);
  }
}
