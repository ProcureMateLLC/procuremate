import { cache } from 'react';
import { createClient } from '@/lib/supabase/server';
import { deriveUserName } from '@/components/design/format';
import { loadActorNames } from '@/lib/inventory/actor-names';
import { logger } from '@/lib/logger';

/**
 * The signed-in person's display name: the name on their profile, else one
 * derived from their email. Same rule as every "who" chip (`loadActorNames`),
 * so the sidebar and Home's greeting name a person the way Activity does
 * ("Riley Example", not "Rileyexample1").
 *
 * Cached per request, so the shell and Home share one read. A failed read
 * falls back to the email-derived name; a greeting is never worth an error.
 */
export const loadViewerName = cache(async function loadViewerName(
  userId: string,
  organizationId: string,
  email: string,
): Promise<string> {
  try {
    const supabase = await createClient();
    const names = await loadActorNames(supabase, organizationId, [userId]);
    return names.get(userId) ?? deriveUserName(email);
  } catch (error) {
    logger.warn('viewer name read failed; using the email-derived name', {
      message: error instanceof Error ? error.message : String(error),
    });
    return deriveUserName(email);
  }
});
