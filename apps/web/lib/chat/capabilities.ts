// Resolves the granted capability list for a user. Used by the chat tool-use
// system prompt and the confirm endpoint's defense-in-depth pre-check.
// Joins users → role_capabilities by role.
import type { SupabaseClient } from '@supabase/supabase-js';
import type { UserRole } from '@procuremate/shared-types';
import { canRunResearch } from '@/lib/auth/research-access';

interface Sb {
  from: SupabaseClient['from'];
}

const RESEARCH_CAPABILITY = 'recommendation.research';

/**
 * Force the resolved capability list to match the single research rule
 * (`canRunResearch`): owner/manager always have `recommendation.research`,
 * staff never do — regardless of what `role_capabilities` returned. This keeps
 * Argus (system-prompt copy + soft gate + confirm-time hard gate) in lockstep
 * with the role-gated HTTP research routes, so a missing seed row (migration
 * 0054) can't dead-end an owner and a stray row can't let staff through (PM-247).
 * Pure so it can be unit-tested without a DB.
 */
export function withResearchAccess(capabilities: string[], role: UserRole): string[] {
  const withoutResearch = capabilities.filter((c) => c !== RESEARCH_CAPABILITY);
  return canRunResearch(role) ? [...withoutResearch, RESEARCH_CAPABILITY] : withoutResearch;
}

/**
 * Capabilities Argus should treat as granted for this user: the
 * `role_capabilities` matrix, reconciled with the research rule above. This is
 * the chat-side entry point (turn + confirm routes) — prefer it over
 * `getGrantedCapabilities` so the research gate stays consistent everywhere.
 */
export async function getChatCapabilities(
  sb: Sb,
  userId: string,
  role: UserRole,
): Promise<string[]> {
  const granted = await getGrantedCapabilities(sb, userId);
  return withResearchAccess(granted, role);
}

export async function getGrantedCapabilities(sb: Sb, userId: string): Promise<string[]> {
  const { data: userRow, error: userErr } = await sb
    .from('users')
    .select('role')
    .eq('id', userId)
    .maybeSingle();
  if (userErr) throw new Error(userErr.message);
  const role = (userRow as { role?: string } | null)?.role;
  if (!role) return [];

  const { data, error } = await sb
    .from('role_capabilities')
    .select('capability')
    .eq('role', role)
    .eq('granted', true);
  if (error) throw new Error(error.message);
  return ((data ?? []) as { capability: string }[]).map((r) => r.capability);
}
