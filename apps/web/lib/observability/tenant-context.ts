import * as Sentry from '@sentry/nextjs';
import type { Vertical } from '@procuremate/shared-types';

/**
 * Stamp the current request's Sentry scope with tenant identity so every
 * event (error/trace) is sliceable by business. Fails open: if Sentry is
 * uninitialized or throws, this is a no-op — observability must never break
 * a request.
 */
export function setTenantScope(ctx: {
  userId: string;
  organizationId: string;
  vertical: Vertical;
}): void {
  try {
    Sentry.setUser({ id: ctx.userId });
    Sentry.setTag('organization_id', ctx.organizationId);
    Sentry.setTag('vertical', ctx.vertical);
  } catch {
    // swallow — never let telemetry break the request
  }
}
