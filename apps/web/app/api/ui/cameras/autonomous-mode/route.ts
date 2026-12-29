import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, failInternal, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { autonomousModeChangeSchema } from '@/lib/cameras/autonomous-mode';

const MAX_BODY_BYTES = 1024;
const FORBIDDEN = 'Only an owner or manager can change this.';

const bodySchema = z.object({ enabled: z.boolean() }).strict();

/**
 * The one switch for autonomous mode (PM-497). `set_camera_autonomous_mode`
 * re-checks the role, writes both settings and the audit row in one
 * transaction; this route only validates and answers.
 */
export async function POST(request: Request) {
  try {
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) return fail(FORBIDDEN, 403, 'forbidden');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = bodySchema.parse(await readBoundedJson(request, MAX_BODY_BYTES));
    // Turning it off only stops automatic writes, so a locked workspace may
    // always do that; only turning it on waits for the workspace to unlock.
    if (body.enabled) {
      const locked = await requireUnlockedWorkspace();
      if (locked) return locked;
    }

    const supabase = await createClient();
    // Untyped RPC: `set_camera_autonomous_mode` is not in the generated types,
    // which would otherwise ship a phone build for one settings call.
    const { data, error } = await (supabase.rpc(
      'set_camera_autonomous_mode' as never,
      { p_enabled: body.enabled } as never,
    ) as unknown as PromiseLike<{ data: unknown; error: { message?: string | null } | null }>);
    if (error) {
      if (/^forbidden:/i.test(error.message?.trim() ?? '')) {
        return fail(FORBIDDEN, 403, 'forbidden');
      }
      return fromRpcError(error);
    }
    const answer = autonomousModeChangeSchema.safeParse(data);
    if (!answer.success) return failInternal(new Error('autonomous mode answer off contract'));
    return ok({ enabled: answer.data.enabled });
  } catch (error) {
    return fromError(error);
  }
}
