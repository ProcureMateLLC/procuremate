import 'server-only';
import { cache } from 'react';
import { requireSession } from '@/lib/auth/session';
import { getEnv } from '@/lib/env';
import { isCameraPreviewer } from './availability';

/**
 * Whether THIS session gets the Camera Helper surfaces (PM-284).
 *
 * The one place that knows `CAMERA_PREVIEW_EMAILS` exists. Every server surface
 * that gates Helper setup calls this instead of pairing the env var
 * with `isCameraPreviewer` itself, so widening the rule later (a domain
 * suffix, a per-org flag) is one edit rather than a hunt for call sites.
 *
 * `server-only` and cache() are both load-bearing: the first keeps the allowlist
 * out of the client bundle by making a client import a build error rather than a
 * silent `undefined`, and the second means the several server components that
 * ask during one render resolve a single session lookup and one identical answer.
 */
export const cameraAccessForSession = cache(async (): Promise<boolean> => {
  const session = await requireSession();
  return cameraAccessForEmail(session.email);
});

/** The same verdict for a signed-in user who may not have a workspace yet (onboarding). */
export function cameraAccessForEmail(email: string | null | undefined): boolean {
  return isCameraPreviewer(email, getEnv().CAMERA_PREVIEW_EMAILS);
}
