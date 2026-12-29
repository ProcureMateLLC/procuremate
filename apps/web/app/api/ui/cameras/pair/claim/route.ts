import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { getSession } from '@/lib/auth/session';
import { ok, fail, fromError, failInternal } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { pairClaimSchema } from '@/lib/agent/schemas';
import { canAdminister } from '@/lib/auth/permissions';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';

export const dynamic = 'force-dynamic';
const MAX_PAIR_CLAIM_BODY_BYTES = 4 * 1024;

/**
 * Claim an unpaired Helper into the signed-in admin's workspace (PM-481).
 *
 * An agent id identifies an expiring pairing request, not consent to link it.
 * The setup page must show an explicit confirmation before sending confirmed:
 * true; simply opening a ?pair= link must never bind a Helper to a workspace.
 */
export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) return fail('Forbidden', 403, 'forbidden');
    if (!cameraAgentServerPolicy.pairingEnabled) {
      return fail('Camera runtime pairing is not available', 503, 'feature_disabled');
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    // Also cap per-IP so a single actor can't farm claim attempts across
    // throwaway accounts (start/ is IP-limited too — keep claim symmetric). Key
    // on the trusted-edge IP, not the forgeable left-most x-forwarded-for.
    const ipLimited = await checkRateLimit(rateLimiters.auth, `pair-claim-ip:${getClientIp(req)}`);
    if (ipLimited) return ipLimited;

    const body = pairClaimSchema.parse(await readBoundedJson(req, MAX_PAIR_CLAIM_BODY_BYTES));
    const sb = createServiceRoleClient();
    const { data: agent, error: lookupError } = await sb
      .from('agents')
      .select('id, pairing_expires_at, agent_version')
      .eq('id', body.agent_id)
      .eq('status', 'unpaired')
      .is('organization_id', null)
      .maybeSingle();
    if (lookupError) return failInternal(lookupError);
    if (!agent) {
      return fail(
        'This setup link has expired. Open camera setup on the Helper computer again.',
        404,
        'invalid_pairing',
      );
    }
    if (!cameraAgentServerPolicy.isVersionSupported(agent.agent_version)) {
      return fail('This camera runtime must be updated before pairing', 426, 'update_required');
    }
    const now = new Date();
    if (!agent.pairing_expires_at || new Date(agent.pairing_expires_at) <= now) {
      return fail(
        'This setup link has expired. Open camera setup on the Helper computer again.',
        404,
        'invalid_pairing',
      );
    }
    const { data: claimed, error } = await sb
      .from('agents')
      .update({
        organization_id: session.organizationId,
        status: 'offline',
        name: body.name ?? null,
        pairing_code: null,
        pairing_expires_at: null,
      })
      .eq('id', agent.id)
      .eq('status', 'unpaired')
      .is('organization_id', null)
      .gte('pairing_expires_at', now.toISOString())
      .select('id, name')
      .maybeSingle();
    if (error) return failInternal(error);
    if (!claimed) {
      return fail('This Helper was claimed by another request', 409, 'pairing_conflict');
    }
    return ok({ agent_id: claimed.id, name: claimed.name });
  } catch (e) {
    return fromError(e);
  }
}
