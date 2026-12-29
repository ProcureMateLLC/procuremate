import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { loadConnections, connectionHandleIsExclusive } from '@/lib/ordering/connections-load';
import { missingOrderingEnv, zincApiKey } from '@/lib/ordering/config';
import { zincRequest } from '@/lib/ordering/providers/zinc/client';
import { isOrderableRetailer } from '@/lib/ordering/retailer';
import { looksLikeOneTimeCode, ONE_TIME_CODE_MESSAGE } from '@/lib/ordering/totp-secret';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  retailer: z.string().refine(isOrderableRetailer, 'Unsupported retailer'),
  email: z.string().email(),
  password: z.string().min(1).max(256),
  totpSecret: z
    .string()
    .max(256)
    .optional()
    .refine((v) => v === undefined || !looksLikeOneTimeCode(v), ONE_TIME_CODE_MESSAGE),
});

export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const sb = await createClient();
    return ok({ connections: await loadConnections(sb, session.organizationId) });
  } catch (err) {
    return fromError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') {
      return fail('Only owners and managers can connect a retailer account', 403, 'capability');
    }
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;
    const gated = await requireRestockAccess();
    if (gated) return gated;

    const missing = missingOrderingEnv();
    if (missing) {
      return fail(`Ordering is not configured yet (missing ${missing})`, 503, 'not_configured');
    }

    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      const totpRefused = parsed.error.issues.some((issue) => issue.path[0] === 'totpSecret');
      return fail(totpRefused ? ONE_TIME_CODE_MESSAGE : 'Invalid connection details', 422);
    }
    const { retailer, email, password, totpSecret } = parsed.data;

    // Already connected? A new sign-in replaces that handle, and the old one is
    // revoked at the provider once the new one is saved (below), so no second
    // copy of the store credentials is left there. A failed ownership read
    // stops the operation before we transmit new credentials.
    const admin = createServiceRoleClient();
    const { data: previous, error: previousError } = await admin
      .from('retailer_connections')
      .select('external_ref')
      .eq('organization_id', session.organizationId)
      .eq('provider', 'zinc')
      .eq('retailer', retailer)
      .maybeSingle();
    if (previousError) return fromRpcError(previousError);

    // The password goes to the provider and NOWHERE else: we persist only the
    // opaque handle it returns. It never touches our database and is never
    // logged (the client seam does not log request bodies).
    const created = await zincRequest<{ id: string; short_id?: string }>('/managed-accounts', {
      method: 'POST',
      body: { retailer, email, password, ...(totpSecret ? { totp_secret: totpSecret } : {}) },
      apiKey: zincApiKey(),
    });

    const externalRef = created.short_id ?? created.id;
    const { data, error } = await admin.rpc('retailer_connection_upsert_for_org', {
      p_organization_id: session.organizationId,
      p_connected_by: session.userId,
      p_provider: 'zinc',
      p_retailer: retailer,
      p_external_ref: externalRef,
    });
    if (error) return fromRpcError(error);

    const replaced = previous?.external_ref;
    if (replaced && replaced !== externalRef) {
      try {
        if (await connectionHandleIsExclusive(admin, session.organizationId, 'zinc', replaced)) {
          await zincRequest(`/managed-accounts/${encodeURIComponent(replaced)}`, {
            method: 'DELETE',
            apiKey: zincApiKey(),
          });
        }
      } catch (err) {
        logger.warn('ordering: replaced managed-account delete failed at provider', {
          subsystem: 'web:ordering',
          organization_id: session.organizationId,
          retailer,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    logger.info('ordering: retailer connected', {
      subsystem: 'web:ordering',
      organization_id: session.organizationId,
      retailer,
    });

    return ok({ id: data, retailer });
  } catch (err) {
    return fromError(err);
  }
}
