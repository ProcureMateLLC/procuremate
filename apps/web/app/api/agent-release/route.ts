import { fail, ok, fromError } from '@/lib/api/respond';
import { canAdminister } from '@/lib/auth/permissions';
import { getSession } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

/**
 * GET /api/agent-release — the retired standalone Camera Helper download.
 *
 * Desktop (/desktop) is the only supported install; no standalone release is
 * published, so a manager always gets "no release" (`{ available: false }`).
 * The same session and manager checks stay so every caller gets the answer it
 * got before the download page was retired.
 */
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (!canAdminister(session.role)) {
      return fail('Only managers can check for Camera Helper releases.', 403, 'forbidden');
    }
    return ok({ available: false as const });
  } catch (error) {
    return fromError(error);
  }
}
