import { cache } from 'react';
import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { bearerToken, createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { setTenantScope } from '@/lib/observability/tenant-context';
import { REQUEST_ID_HEADER, setRequestScope } from '@/lib/observability/request-id';
import { enterRequestContext } from '@/lib/observability/request-context';
import type { User } from '@supabase/supabase-js';
import type { Vertical } from '@procuremate/shared-types';
import { isRedirectError } from 'next/dist/client/components/redirect-error';
import { readVerifiedUser } from './verified-user';
import { SessionUnavailableError } from './session-unavailable';

export interface SessionContext {
  userId: string;
  email: string;
  organizationId: string;
  organizationName: string;
  vertical: Vertical;
  role: 'owner' | 'manager' | 'staff';
}

interface OrgRow {
  name: string;
  vertical: string;
  deleted_at: string | null;
}
interface UserOrgRow {
  organization_id: string;
  role: string;
  organizations: OrgRow | OrgRow[] | null;
}

/**
 * Resolve identity and keep the exact same request client for the RLS-scoped
 * reads that follow. Creating one client in requireSession and another in
 * getAuthUser lets both try to rotate the same near-expiry refresh token; one
 * then loses that race and an authenticated request can be reported as 401.
 */
const getRequestAuth = cache(async function getRequestAuth() {
  const supabase = await createClient();
  const token = await bearerToken();
  const user = await readVerifiedUser(supabase, token ?? undefined);
  return { supabase, user };
});

/**
 * The verified auth user for this request, shared with requireSession and
 * anything else that needs auth-level facts such as `user_metadata`.
 */
export const getAuthUser = cache(async function getAuthUser(): Promise<User | null> {
  return (await getRequestAuth()).user;
});

/**
 * Required session loader for authenticated pages and API routes.
 * Redirects to /login if no session, /setup if no users row, /onboarding if no org.
 *
 * Reads the users row first via the user's session-bound client (RLS-respected).
 * If RLS hides the row even for the row's owner — a known recursion edge case
 * with `current_organization_id()` on a fresh tenant — falls back to a service-
 * role read keyed strictly to `auth.uid()`. Tenant safety is preserved because
 * we only ever read the row whose primary key matches the authenticated user.
 */
export const requireSession = cache(async function requireSession(): Promise<SessionContext> {
  const { supabase, user } = await getRequestAuth();

  if (!user) redirect('/login');

  let row: UserOrgRow | null = null;

  // removed_at filter (§6.5): a soft-removed member has no active org, so they
  // fall through to /setup on their very next request — immediate revocation.
  try {
    const { data: userScoped } = await supabase
      .from('users')
      .select(
        'organization_id, role, organizations!users_organization_id_fkey(name, vertical, deleted_at)',
      )
      .eq('id', user.id)
      .is('removed_at', null)
      .maybeSingle();
    if (userScoped) row = userScoped;

    if (!row) {
      const admin = createServiceRoleClient();
      const { data: adminScoped, error: adminError } = await admin
        .from('users')
        .select(
          'organization_id, role, organizations!users_organization_id_fkey(name, vertical, deleted_at)',
        )
        .eq('id', user.id)
        .is('removed_at', null)
        .maybeSingle();
      if (adminError) throw adminError;
      if (adminScoped) row = adminScoped;
    }
  } catch (error) {
    throw new SessionUnavailableError(error);
  }

  if (!row) redirect('/onboarding');

  const org = Array.isArray(row.organizations) ? row.organizations[0] : row.organizations;
  if (!org) redirect('/onboarding');
  // Org soft-deleted (Q-MT-2): no active workspace — sign them back to login.
  if (org.deleted_at) redirect('/login');

  // Stamp the Sentry scope so every error/trace in this request is attributed
  // to the tenant, and joined to the client-visible x-request-id (no-op when
  // Sentry is unconfigured). Done here because this is the one seam every
  // authenticated route already passes through — 93 of them — so no handler
  // has to remember.
  // Guarded: `headers()` throws outside a request scope (static generation, and
  // any unit test that calls requireSession directly). Telemetry must never be
  // the reason an authenticated request fails — the same fail-open contract as
  // setTenantScope directly below.
  try {
    const requestId = (await headers()).get(REQUEST_ID_HEADER);
    setRequestScope(requestId);
    // Same id, second sink: Sentry gets it as a tag above, stdout gets it via
    // request-scoped storage here. The stdout half is the one that still works
    // with no DSN configured.
    enterRequestContext(requestId);
  } catch {
    // no request scope available — correlation is best-effort
  }
  setTenantScope({
    userId: user.id,
    organizationId: row.organization_id,
    vertical: org.vertical as Vertical,
  });

  return {
    userId: user.id,
    email: user.email ?? '',
    organizationId: row.organization_id,
    organizationName: org.name,
    vertical: org.vertical as Vertical,
    role: row.role as SessionContext['role'],
  };
});

/** API-route variant — only a real auth/org redirect means no usable session. */
export const getSession = cache(async function getSession(): Promise<SessionContext | null> {
  try {
    return await requireSession();
  } catch (error) {
    if (isRedirectError(error)) return null;
    throw error;
  }
});
