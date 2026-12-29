import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { hasCapability } from '@/lib/auth/capabilities';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import {
  confirmRetainedPurchaseFile,
  readPurchaseFile,
  purchaseFileTargets,
  prepareRetainedPurchaseFile,
} from '@/lib/sources/purchase-files';
import { SourceProcessingError } from '@/lib/sources/processing';

export const dynamic = 'force-dynamic';
interface Context {
  params: Promise<{ id: string }>;
}
export async function GET(request: NextRequest, context: Context) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Purchase review permission required', 403, 'capability');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const id = (await context.params).id;
    const recordId = request.nextUrl.searchParams.get('targetsFor');
    const sb = await createClient();
    return ok(
      recordId
        ? await purchaseFileTargets(sb, id, recordId)
        : await readPurchaseFile(sb, session, id),
    );
  } catch (error) {
    if (error instanceof SourceProcessingError)
      return fail('Retained file unavailable', error.code === 'forbidden' ? 403 : 503, error.code);
    return fromError(error);
  }
}
export async function POST(request: NextRequest, context: Context) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    if (session.role === 'staff')
      return fail('Purchase review permission required', 403, 'capability');
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const sb = await createClient();
    if (!(await hasCapability(sb, session.userId, 'invoice.confirm')))
      return fail('Purchase review permission required', 403, 'capability');
    const input: unknown = await readBoundedJson(request, 262144);
    const id = (await context.params).id;
    if (z.strictObject({ action: z.literal('prepare') }).safeParse(input).success)
      return ok(await prepareRetainedPurchaseFile(sb, createServiceRoleClient(), session, id));
    return ok(await confirmRetainedPurchaseFile(sb, session, id, input));
  } catch (error) {
    if (error instanceof SourceProcessingError)
      return fail(
        'File confirmation could not be saved. Reload the retained review and try again.',
        error.code === 'forbidden' ? 403 : error.code === 'conflict' ? 409 : 503,
        error.code,
      );
    return fromError(error);
  }
}
