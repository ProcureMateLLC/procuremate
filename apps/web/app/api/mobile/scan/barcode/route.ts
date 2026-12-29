import type { MobileBarcodeMatch } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { topCatalogMatch } from '@/lib/inventory/catalog-match';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { canonicalCodes } from '@/lib/vision/normalize';

export const dynamic = 'force-dynamic';

// A scanner payload is a single short code; anything longer is not a barcode.
const barcodeBodySchema = z.object({ code: z.string().trim().min(1).max(64) }).strict();

/**
 * Resolves one scanned barcode to a product this organization already stocks.
 *
 * Read-only and org-scoped: `topCatalogMatch` is the same code-first matcher the
 * photo scan uses, so a barcode and a photo of the same label agree. A code that
 * does not normalize to a known identifier shape returns `match: null` rather
 * than fuzzy-matching digits against product names.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const body = barcodeBodySchema.parse(await request.json());
    const [code] = canonicalCodes([body.code]);
    if (code === undefined) {
      return ok<MobileBarcodeMatch>({ code: body.code, match: null });
    }

    const client = await createClient();
    // Empty name keeps this a pure code lookup — a barcode must never fuzzy-match
    // a product by name.
    const match = await topCatalogMatch(client, session.organizationId, '', [code]);
    return ok<MobileBarcodeMatch>({ code, match: match?.via === 'code' ? match : null });
  } catch (error) {
    return fromError(error);
  }
}
