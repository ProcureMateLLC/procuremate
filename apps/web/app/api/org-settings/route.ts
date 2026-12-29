import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { orgSettingSchema } from '@/lib/validation/schemas';
import { setOrgSetting } from '@/lib/inventory/writes';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = orgSettingSchema.parse(await req.json());
    const supabase = await createClient();
    try {
      await setOrgSetting(supabase, { key: body.key, value: body.value });
    } catch (rpcErr) {
      // `forbidden:` → 403, `invalid:` → 422, anything else → 500 + Sentry.
      return fromRpcError({ message: rpcErr instanceof Error ? rpcErr.message : String(rpcErr) });
    }
    return ok({ saved: true });
  } catch (e) {
    return fromError(e);
  }
}
