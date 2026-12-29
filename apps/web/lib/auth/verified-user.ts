import {
  isAuthApiError,
  isAuthSessionMissingError,
  type SupabaseClient,
  type User,
} from '@supabase/supabase-js';
import { SessionUnavailableError } from './session-unavailable';

function isRejectedSession(error: unknown): boolean {
  return (
    isAuthSessionMissingError(error) ||
    (isAuthApiError(error) && [400, 401, 403].includes(error.status))
  );
}

/** Keep Supabase's verified identity check; distinguish outages from signed-out users. */
export async function readVerifiedUser(
  supabase: Pick<SupabaseClient, 'auth'>,
  token?: string,
): Promise<User | null> {
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error) {
      if (isRejectedSession(error)) return null;
      throw new SessionUnavailableError(error);
    }
    return data.user;
  } catch (error) {
    if (isRejectedSession(error)) return null;
    if (error instanceof SessionUnavailableError) throw error;
    throw new SessionUnavailableError(error);
  }
}
