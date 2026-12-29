import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { cookies, headers } from 'next/headers';
import type { Database } from '@procuremate/shared-types/database.types';

/**
 * Reads a validated `Authorization: Bearer <jwt>` off the current request, or null.
 * The mobile (bundled Capacitor) client authenticates with a bearer token instead
 * of the SSR session cookie; browsers never send this header, so the web app's
 * cookie path is unaffected. Exported so `lib/auth/session.ts` can resolve the user
 * from the same token it binds the client to.
 */
export async function bearerToken(): Promise<string | null> {
  const authorization = (await headers()).get('authorization');
  if (!authorization) return null;
  const [scheme, token] = authorization.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}

/** Use in Server Components, Server Actions, and Route Handlers. Honors the user's session cookie + RLS. */
export async function createClient() {
  // Bearer (mobile) transport: bind the client to the JWT so PostgREST applies RLS
  // via the token's claims, and read no cookies. Additive — the cookie branch below
  // is byte-identical to before for every browser request.
  const token = await bearerToken();
  if (token) {
    return createServerClient<Database>(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        global: { headers: { Authorization: `Bearer ${token}` } },
        cookies: { getAll: () => [], setAll: () => undefined },
        auth: { persistSession: false, autoRefreshToken: false },
      },
    );
  }

  const cookieStore = await cookies();
  return createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            );
          } catch {
            // Called from a Server Component — set is ignored, middleware will refresh.
          }
        },
      },
    },
  );
}

// `createServiceRoleClient` is deliberately NOT re-exported here. Its single
// source of truth is `./service` — the plain `@supabase/supabase-js` client,
// which is the correct primitive for a cookieless admin connection.
//
// It bypasses RLS. Re-exporting it from this module let callers write
// `import { createClient, createServiceRoleClient } from '@/lib/supabase/server'`,
// where the RLS bypass is visually indistinguishable from the ordinary
// user-scoped client in review — one character of difference between a query
// the database will tenant-scope for you and one it will not.
//
// Import it from '@/lib/supabase/service' instead, so every bypass is greppable
// and self-evident in a diff. Enforced by `no-restricted-imports` in
// apps/web/eslint.config.mjs.
