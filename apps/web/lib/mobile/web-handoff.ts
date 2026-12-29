import { createHmac, timingSafeEqual } from 'node:crypto';
import type { MobileWebDestination } from '@procuremate/shared-types';
import { getEnv } from '@/lib/env';

const MOBILE_WEB_DESTINATIONS: Record<MobileWebDestination, string> = {
  'settings-members': '/settings?tab=members',
  'settings-thresholds': '/settings?tab=thresholds',
  'settings-vendors': '/settings?tab=vendors',
  'settings-billing': '/settings?tab=billing',
  camera: '/camera',
  'settings-notifications': '/settings/notifications',
  locations: '/locations',
  inventory: '/inventory',
  // review_decision is on, so the phone decides detections itself -- this
  // destination is the fallback for whenever that flag is off (a server
  // rollback, an older client). Staff-allowed on purpose: the person
  // standing at the shelf a camera flagged is exactly who gets sent.
  'inventory-review': '/inventory?tab=needs_review',
};

const MANAGER_ONLY_DESTINATIONS = new Set<MobileWebDestination>([
  'settings-members',
  'settings-thresholds',
  'settings-vendors',
  'settings-billing',
  'settings-notifications',
  'camera',
  'locations',
]);

const MOBILE_WEB_HANDOFF_TTL_SECONDS = 600;
const HANDOFF_SIGNATURE_CONTEXT = 'procuremate-mobile-web-handoff-v1';

export interface MobileWebHandoffAssertion {
  userId: string;
  organizationId: string;
  destination: MobileWebDestination;
  resourceId: string | null;
  issuedAt: number;
  expiresAt: number;
}

type MobileRole = 'owner' | 'manager' | 'staff';

function nowSeconds(now?: number): number {
  return now ?? Math.floor(Date.now() / 1000);
}

function handoffSecret(): string {
  const env = getEnv();
  const configured = env.MOBILE_WEB_HANDOFF_SECRET ?? env.CRON_SECRET;
  if (configured) return configured;
  if (env.NODE_ENV === 'production') {
    throw new Error('MOBILE_WEB_HANDOFF_SECRET or CRON_SECRET must be set in production');
  }
  return 'dev-mobile-web-handoff-secret-do-not-use-in-prod';
}

function signature(body: string): string {
  return createHmac('sha256', handoffSecret())
    .update(HANDOFF_SIGNATURE_CONTEXT)
    .update('\0')
    .update(body)
    .digest('base64url');
}

export function mobileWebDestination(
  value: string | undefined | null,
): MobileWebDestination | null {
  if (!value || !Object.hasOwn(MOBILE_WEB_DESTINATIONS, value)) return null;
  return value as MobileWebDestination;
}

export function mobileWebTarget(
  value: string | undefined | null,
  resourceId?: string | null,
): string | null {
  const destination = mobileWebDestination(value);
  if (!destination) return null;
  if (resourceId !== undefined && resourceId !== null) return null;
  return MOBILE_WEB_DESTINATIONS[destination];
}

export function mobileWebDestinationAllowed(
  value: string | undefined | null,
  role: MobileRole,
): boolean {
  const destination = mobileWebDestination(value);
  if (!destination) return false;
  return role !== 'staff' || !MANAGER_ONLY_DESTINATIONS.has(destination);
}

export function signMobileWebHandoff(
  payload: Pick<
    MobileWebHandoffAssertion,
    'userId' | 'organizationId' | 'destination' | 'resourceId'
  >,
  opts: { now?: number } = {},
): string {
  const issuedAt = nowSeconds(opts.now);
  const assertion: MobileWebHandoffAssertion = {
    ...payload,
    issuedAt,
    expiresAt: issuedAt + MOBILE_WEB_HANDOFF_TTL_SECONDS,
  };
  const body = Buffer.from(JSON.stringify(assertion)).toString('base64url');
  return `${body}.${signature(body)}`;
}

export function verifyMobileWebHandoff(
  token: string | undefined | null,
  opts: { now?: number } = {},
): MobileWebHandoffAssertion | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, providedSignature] = parts;
  if (!body || !providedSignature) return null;

  const provided = Buffer.from(providedSignature, 'base64url');
  const expected = Buffer.from(signature(body), 'base64url');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;

  try {
    const value = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as Partial<MobileWebHandoffAssertion>;
    const destination = mobileWebDestination(value.destination);
    const resourceId = value.resourceId ?? null;
    if (
      typeof value.userId !== 'string' ||
      value.userId.length === 0 ||
      typeof value.organizationId !== 'string' ||
      value.organizationId.length === 0 ||
      !destination ||
      mobileWebTarget(destination, resourceId) === null ||
      typeof value.issuedAt !== 'number' ||
      !Number.isInteger(value.issuedAt) ||
      typeof value.expiresAt !== 'number' ||
      !Number.isInteger(value.expiresAt)
    ) {
      return null;
    }

    const now = nowSeconds(opts.now);
    const lifetime = value.expiresAt - value.issuedAt;
    if (
      lifetime <= 0 ||
      lifetime > MOBILE_WEB_HANDOFF_TTL_SECONDS ||
      value.issuedAt > now + 60 ||
      now > value.expiresAt
    ) {
      return null;
    }

    return {
      userId: value.userId,
      organizationId: value.organizationId,
      destination,
      resourceId,
      issuedAt: value.issuedAt,
      expiresAt: value.expiresAt,
    };
  } catch {
    return null;
  }
}

export function mobileContinuePath(token: string): string {
  return `/mobile-continue?${new URLSearchParams({ token }).toString()}`;
}

export function mobileWebWorkspaceDecision(
  session: Pick<MobileWebHandoffAssertion, 'userId' | 'organizationId'> | null,
  assertion: MobileWebHandoffAssertion,
): 'login' | 'mismatch' | 'continue' {
  if (!session) return 'login';
  if (session.userId !== assertion.userId || session.organizationId !== assertion.organizationId) {
    return 'mismatch';
  }
  return 'continue';
}
