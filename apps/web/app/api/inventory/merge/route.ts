import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { inventoryMergeSchema } from '@/lib/validation/schemas';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import {
  MergeCommandError,
  MergePairLoadError,
  mergeDuplicateProducts,
} from '@/lib/inventory/merge-command';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

// Map the RPC's prefixed exceptions to friendly copy + status. Anything starting
// with "forbidden:" is a capability denial (403); "invalid:" is a 422.
function translateRpcError(message: string): { message: string; status: 403 | 422 } {
  const m = message.replace(/^(forbidden|invalid):\s*/, '');
  if (message.startsWith('forbidden:')) {
    return { message: m, status: 403 };
  }
  return { message: m, status: 422 };
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = inventoryMergeSchema.parse(await req.json());
    const supabase = await createClient();
    // The pair validation, the product-level merge and its audit row all live in
    // lib/inventory/merge-command — Argus's merge action calls the same function.
    const { summary } = await mergeDuplicateProducts(supabase, session, body);
    return ok(summary);
  } catch (err) {
    if (err instanceof MergeCommandError) return fail(err.message, 422);
    if (err instanceof MergePairLoadError) return failInternal(err.pgError);
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errMsg.startsWith('forbidden:') || errMsg.startsWith('invalid:')) {
      const { message, status } = translateRpcError(errMsg);
      return fail(message, status);
    }
    return fromError(err);
  }
}
