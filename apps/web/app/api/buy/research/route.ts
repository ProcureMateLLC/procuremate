import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { runUrgencySweep, runResearchSweep } from '@/lib/buy-agent/engine';
import { runVerdictSweep } from '@/lib/buy-agent/verdict-sweep';
import { missingResearchEnv } from '@/lib/buy-agent/research-config';
import { canRunResearch } from '@/lib/auth/research-access';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const bodySchema = z.object({
  itemId: z.string().uuid().optional(),
  modeOverride: z.enum(['smart', 'cheapest', 'consolidated']).optional(),
});

/**
 * Buy Agent trigger — runs Stage 1 (urgency sweep) then Stage 2 (research sweep).
 * Owner/manager only. Authenticates the user, derives the org from the session,
 * then hands a service-role client to the engine which writes only through the
 * service-role-only RPC.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    if (!canRunResearch(session.role)) {
      return fail('Only owners and managers can run price research', 403, 'capability');
    }
    // Research is billable Claude + Tavily spend across the whole catalogue, and
    // it writes the recommendations the board is made of. A gated org should not
    // be paying to populate a board nobody there can open.
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;
    // This route fans one click out into dozens of billable Claude + Tavily calls.
    // The sweep itself also checks per item, but answering 402 here is what makes
    // the UI offer "add credit" instead of reporting an empty, unexplained result.
    const noCredit = await assertAiCredit(session.organizationId);
    if (noCredit) return noCredit;

    const missingEnv = missingResearchEnv();
    if (missingEnv) {
      return fail(`Price research is not configured yet (missing ${missingEnv})`, 503);
    }

    const { itemId, modeOverride } = bodySchema.parse(await req.json().catch(() => ({})));
    const sb = createServiceRoleClient();

    const urgencyResult = await runUrgencySweep(sb, session.organizationId);

    const result = await runResearchSweep(sb, session.organizationId, {
      onlyItemId: itemId,
      forceAll: !itemId,
      modeOverride,
      urgencyContext: urgencyResult.byItem,
      vertical: session.vertical,
    });

    // Verdict layer (spec 04): resolve verdict + price context on every active
    // rec now that urgency and prices are fresh. Deterministic; one cheap model
    // call per changed reason.
    const verdictResult = await runVerdictSweep(sb, session.organizationId);

    return ok({
      ...result,
      urgencyUpdated: urgencyResult.updated,
      verdictsWritten: verdictResult.written,
    });
  } catch (e) {
    return fromError(e);
  }
}
