import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';

/**
 * Public lookup of an invitation by token, so the accept page can show "you've
 * been invited to {org}" and prefill the email before the recipient signs in.
 * Token-gated (unguessable UUID) — the holder is the intended recipient (§4.4).
 * Returns only display-safe fields, never the inviter or org internals.
 */
export async function GET(req: NextRequest) {
  try {
    // Unauthenticated + service-role lookup that leaks an email per valid token —
    // 5/15min/IP to block token enumeration / scraping.
    const limited = await checkRateLimit(rateLimiters.login, `invite-info:${getClientIp(req)}`);
    if (limited) return limited;

    const token = req.nextUrl.searchParams.get('token');
    if (!token) return fail('token required', 400);

    const admin = createServiceRoleClient();
    const { data, error } = await admin
      .from('invitations')
      .select('email, status, expires_at, organizations(name)')
      .eq('token', token)
      .maybeSingle();

    if (error) return failInternal(error);
    if (!data) return ok({ found: false });

    const org = Array.isArray(data.organizations) ? data.organizations[0] : data.organizations;
    const expired = new Date(data.expires_at) <= new Date();
    return ok({
      found: true,
      email: data.email,
      organizationName: org?.name ?? 'an organization',
      status: data.status,
      expired,
    });
  } catch (error) {
    return fromError(error);
  }
}
