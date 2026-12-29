import type { SupportedStorage } from '@supabase/supabase-js';

const flowIdPattern = /^[a-zA-Z0-9_-]{8,64}$/;

export function storageKeyForSupabaseUrl(supabaseUrl: string): string {
  const projectRef = new URL(supabaseUrl).hostname.split('.')[0];
  if (projectRef === undefined || projectRef === '') {
    throw new Error('Invalid Supabase project URL');
  }
  return `sb-${projectRef}-auth-token`;
}

export async function readPkceFlowIds(
  storage: SupportedStorage,
  storageKey: string,
): Promise<string[]> {
  const raw = await storage.getItem(`${storageKey}-flows-code-verifier`);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (flowId): flowId is string => typeof flowId === 'string' && flowIdPattern.test(flowId),
        )
      : [];
  } catch {
    return [];
  }
}

export function discoverNewPkceFlowId(before: string[], after: string[]): string {
  const previous = new Set(before);
  const created = after.filter((flowId) => !previous.has(flowId));
  if (created.length !== 1) {
    throw new Error('Could not bind authentication request');
  }
  return created[0]!;
}
