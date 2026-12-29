import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, fromError, ok, failInternal } from '@/lib/api/respond';
import { canAdminister } from '@/lib/auth/permissions';
import { MONITORING_NOTICE_VERSION } from '@/lib/signage/notice';
import { SIGNAGE_ACK_KEY, SIGNAGE_ACK_VERSION_KEY } from '@/lib/signage/read';

export const runtime = 'nodejs';

/**
 * Record that the org has acknowledged posting the monitoring notice (fulfilling
 * the Terms "you agree to post it" step). Stored as data in the generic
 * `org_settings` key/value table — no schema change: when (`SIGNAGE_ACK_KEY`),
 * which notice (`SIGNAGE_ACK_VERSION_KEY`, PM-641), and who (`updated_by` on
 * both rows). Only an owner or manager makes that promise for the workspace;
 * staff can still print the notice.
 *
 * `org_settings` direct writes are REVOKE'd from `authenticated` (migration 0031),
 * so this goes through the service-role client like the other org_settings writers
 * (lib/buy-agent/engine.ts). It stays strictly tenant-scoped: the org id is taken
 * from the verified session, never from the request body.
 */
export async function POST(req: NextRequest) {
  try {
    const blocked = assertSameOrigin(req);
    if (blocked) return blocked;

    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) {
      return fail('Only an owner or manager can confirm the notice is posted.', 403, 'forbidden');
    }

    const now = new Date().toISOString();
    const recorded = { organization_id: session.organizationId, updated_by: session.userId };
    const sb = createServiceRoleClient();
    // eslint-disable-next-line no-restricted-syntax -- org_settings write goes through the service role (authenticated is REVOKE'd); org id is session-derived.
    const { error } = await sb.from('org_settings').upsert(
      [
        { ...recorded, key: SIGNAGE_ACK_KEY, value: now, updated_at: now },
        {
          ...recorded,
          key: SIGNAGE_ACK_VERSION_KEY,
          value: MONITORING_NOTICE_VERSION,
          updated_at: now,
        },
      ],
      { onConflict: 'organization_id,key' },
    );
    if (error) return failInternal(error);
    return ok({ acknowledgedAt: now, version: MONITORING_NOTICE_VERSION });
  } catch (err) {
    return fromError(err);
  }
}
