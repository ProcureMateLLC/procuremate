import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { createVendor, listVendors } from '@/lib/vendor-universe/manage-http';

export async function GET(request: NextRequest) {
  try {
    if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    return incompatible ?? (await listVendors(request));
  } catch (error) {
    return fromError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const id = request.headers.get('X-Client-Request-Id');
    if (!id || !isUuid(id)) return fail('A valid creation key is required', 422, 'invalid_request');
    return await createVendor(request, id);
  } catch (error) {
    return fromError(error);
  }
}
