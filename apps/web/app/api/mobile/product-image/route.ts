import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError } from '@/lib/api/respond';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { productImage } from '@/lib/images/product-image-http';
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export async function GET(request: NextRequest) {
  try {
    if (!(await getSession())) return fail('Unauthorized', 401, 'unauthorized');
    return requireMobileApiVersion(request) ?? (await productImage(request));
  } catch (error) {
    return fromError(error);
  }
}
