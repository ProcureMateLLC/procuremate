import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok, fromRpcError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { audit } from '@/lib/audit/log';
import { requireCompatibleMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { loadCreditState } from '@/lib/ai-credit/balance-load';
import { utcMonthStartIso } from '@/lib/ai-credit/balance';
import { AI_MODEL_TIERS } from '@/lib/ai-credit/tiers';

/**
 * Current AI credit position for the signed-in organization.
 *
 * The handheld shows this on the profile screen and has no other way to read it.
 * Reported in micros, the same unit the credit system meters in — the old shape
 * here was a monthly *call count*, which stopped being the thing that limits AI
 * when metering moved to spend.
 */
export async function GET(request: NextRequest): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    // Shared web/mobile read: browser callers pass untouched, a request that
    // identifies itself as mobile must match the contract — same rule as the
    // shared /api/chat routes.
    const incompatible = requireCompatibleMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const supabase = await createClient();
    const state = await loadCreditState(supabase, session.organizationId);
    return ok({
      included_micros: state.includedMicros,
      included_used_micros: state.includedUsedMicros,
      available_micros: state.availableMicros,
      pct_used: state.pctUsed,
      blocked: state.blocked,
      period_start: utcMonthStartIso(),
    });
  } catch (err) {
    return fromError(err);
  }
}

/**
 * The model tier is the only thing an admin can change here.
 *
 * This route used to PATCH `ai_calls_monthly_cap` — a raw call cap an admin
 * could set as high as 1,000,000, and which nothing has enforced since
 * migration 0085 dropped check_ai_quota(). The included $10 is a plan
 * entitlement, not a self-serve dial; orgs that need more buy credit.
 */
const patchSchema = z.strictObject({
  ai_model_tier: z.enum(AI_MODEL_TIERS),
});

export async function PATCH(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (!canAdminister(session.role)) {
      return fail('You don’t have access to change the AI model', 403);
    }

    const body = patchSchema.parse(await req.json());
    const supabase = await createClient();
    const { data, error } = await supabase.rpc('update_organization_settings', { p_patch: body });
    if (error) return fromRpcError(error);
    const saved = z.object({ ai_model_tier: z.enum(AI_MODEL_TIERS) }).parse(data);
    await audit(session, 'ai_model_tier_changed', {
      target_type: 'organization',
      target_id: session.organizationId,
      metadata: { tier: body.ai_model_tier },
    });
    return ok(saved);
  } catch (err) {
    return fromError(err);
  }
}
