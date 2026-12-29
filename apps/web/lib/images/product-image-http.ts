import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { fail, fromError } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { loadProductImage } from '@/lib/buy/product-image-load';

/** Shared authenticated HTTP shell for the web and mobile product-photo routes. */
export async function productImage(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.productImage, session.userId);
    if (limited) return limited;
    const rawUrl = req.nextUrl.searchParams.get('url');
    if (!rawUrl) return fail('Missing url', 422);
    return (await loadProductImage(rawUrl)) ?? new Response(null, { status: 404 });
  } catch (error) {
    return fromError(error);
  }
}
