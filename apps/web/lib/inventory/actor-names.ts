import type { SupabaseClient } from '@supabase/supabase-js';
import { deriveUserName } from '@/components/design/format';

interface Sb {
  from: SupabaseClient['from'];
}

/**
 * Display names for the user ids present; no ids, no query. Same fallback as
 * the /timeline "who" chip — a real name, else one derived from the email — so
 * a person reads the same wherever they appear. Read through the caller's RLS
 * client, so a name the caller may not see is simply absent.
 */
export async function loadActorNames(
  sb: Sb,
  organizationId: string,
  ids: (string | null)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => typeof id === 'string'))];
  if (unique.length === 0) return new Map();
  const { data, error } = await sb
    .from('users')
    .select('id, name, email')
    .eq('organization_id', organizationId)
    .in('id', unique);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { id: string; name: string | null; email: string }[];
  return new Map(
    rows.map((u) => {
      const named = u.name?.trim() ?? '';
      return [u.id, named.length > 0 ? named : deriveUserName(u.email)] as const;
    }),
  );
}
