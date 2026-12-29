import { MOBILE_API_VERSION, MOBILE_API_VERSION_HEADER } from '@procuremate/shared-types';
import { fail } from '@/lib/api/respond';

export function requireMobileApiVersion(request: Request): Response | null {
  if (request.headers.get(MOBILE_API_VERSION_HEADER) === String(MOBILE_API_VERSION)) {
    return null;
  }

  return fail('Update ProcureMate to continue', 409, 'mobile_version');
}

/**
 * Shared web/chat routes stay available to browser callers, while any request
 * identifying itself as mobile must match the current mobile API contract.
 */
export function requireCompatibleMobileApiVersion(request: Request): Response | null {
  if (request.headers.get(MOBILE_API_VERSION_HEADER) === null) return null;
  return requireMobileApiVersion(request);
}
