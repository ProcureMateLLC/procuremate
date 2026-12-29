import 'server-only';
import { cache } from 'react';
import { getAuthUser } from '@/lib/auth/session';
import { tourCompletedFrom } from './completion';

/**
 * IO: has the signed-in user already been through the tour? Reads the auth
 * user requireSession already fetched for this request (react cache) — no
 * second round trip to the auth server.
 */
export const loadTourCompleted = cache(async function loadTourCompleted(): Promise<boolean> {
  const user = await getAuthUser();
  return tourCompletedFrom(user?.user_metadata) !== null;
});
