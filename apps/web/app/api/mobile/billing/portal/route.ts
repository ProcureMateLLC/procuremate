import type { NextRequest } from 'next/server';
import { POST as openBillingPortal } from '@/app/api/stripe/portal/route';
import { fail, fromError } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireMobileApiVersion } from '@/lib/mobile/version';

export async function POST(request: NextRequest) {
  try {
    if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    return incompatible ?? (await openBillingPortal(request));
  } catch (error) {
    return fromError(error);
  }
}
