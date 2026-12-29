import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { connectionHandleIsExclusive } from '@/lib/ordering/connections-load';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { orderingEnabled, zincApiKey } from '@/lib/ordering/config';
import { zincRequest } from '@/lib/ordering/providers/zinc/client';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const paramsSchema = z.object({ id: z.string().uuid() });

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') {
      return fail('Only owners and managers can disconnect a retailer account', 403, 'capability');
    }
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const parsed = paramsSchema.safeParse(await ctx.params);
    if (!parsed.success) return fail('Invalid connection id', 422);
    const { id } = parsed.data;

    const sb = await createClient();

    // Best-effort revoke at the provider BEFORE dropping the local row: the
    // handle lives on our row, so delete Zinc's side first. A provider failure
    // is logged, not fatal — a stale managed account there is harmless, and the
    // local row is the source of truth for what the UI shows.
    //
    // Read the row DIRECTLY rather than through loadConnections: that loader
    // filters to retailers we can currently order from, so a row for a retired
    // store resolved to undefined here and the revoke was skipped — while the
    // RPC below deleted the row anyway, stranding the customer's store
    // credentials at Zinc with no handle left to revoke them by. Losing the
    // ability to revoke because of a *display* filter is a category error. RLS
    // scopes the read to the org, and the RPC re-checks ownership.
    if (orderingEnabled()) {
      const admin = createServiceRoleClient();
      const { data: target, error } = await admin
        .from('retailer_connections')
        .select('external_ref')
        .eq('id', id)
        .eq('organization_id', session.organizationId)
        .maybeSingle();
      if (error) return fromRpcError(error);
      if (
        target?.external_ref &&
        (await connectionHandleIsExclusive(
          admin,
          session.organizationId,
          'zinc',
          target.external_ref,
        ))
      ) {
        try {
          await zincRequest(`/managed-accounts/${encodeURIComponent(target.external_ref)}`, {
            method: 'DELETE',
            apiKey: zincApiKey(),
          });
        } catch (err) {
          logger.warn('ordering: managed-account delete failed at provider', {
            subsystem: 'web:ordering',
            organization_id: session.organizationId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const { error } = await sb.rpc('retailer_connection_delete', { p_id: id });
    if (error) return fromRpcError(error);

    return ok({ id });
  } catch (err) {
    return fromError(err);
  }
}
