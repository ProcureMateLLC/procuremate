import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { automaticPolicyCommandSchema } from '@/lib/ordering/automatic-policy';
import { loadAutomaticPolicy, mutateAutomaticPolicy } from '@/lib/ordering/automatic-policy-load';

export const dynamic = 'force-dynamic';
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Only owners and managers can view ordering policies', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    return ok({ policy: await loadAutomaticPolicy(await createClient(), session.organizationId) });
  } catch (error) {
    return fromError(error);
  }
}
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Only owners and managers can change ordering policies', 403, 'capability');
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const command = automaticPolicyCommandSchema.parse(await readBoundedJson(req, 70000));
    // Pause remains reachable after a billing/access change. It only removes authority.
    if (command.action !== 'pause') {
      const locked = await requireUnlockedWorkspace();
      if (locked) return locked;
      const gated = await requireRestockAccess();
      if (gated) return gated;
    }
    const result = await mutateAutomaticPolicy(
      await createClient(),
      session.organizationId,
      command,
    );
    if (result.error) {
      if (result.error.code === 'PT409' || result.error.code === '40001')
        return fail(
          'Policy or its resources changed. Reload and review again.',
          409,
          'policy_changed',
        );
      if (result.error.code === '42501')
        return fail('Policy operator permission is no longer available.', 403, 'capability');
      if (result.error.code === '22023')
        return fail(
          'Verify the policy limits, product, store account and delivery address.',
          422,
          'invalid_policy',
        );
      throw result.error;
    }
    return ok({ policy: result.policy });
  } catch (error) {
    if (error instanceof SyntaxError) return fail('Invalid JSON', 422, 'invalid_policy');
    return fromError(error);
  }
}
