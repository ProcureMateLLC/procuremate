import { createClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

/**
 * Server-only client using the service role key. Bypasses RLS — use ONLY for
 * trusted server logic such as the camera worker ingest endpoint, cron jobs,
 * and admin tooling. Never expose to clients. Service-role does not read or
 * write user session cookies.
 */
export function createServiceRoleClient() {
  return createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
      auth: { persistSession: false, autoRefreshToken: false },
    },
  );
}
