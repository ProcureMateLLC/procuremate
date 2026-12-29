import {
  MOBILE_API_VERSION,
  type MobileCapabilities,
  type MobileBootstrap,
  type UserRole,
  type Vertical,
} from '@procuremate/shared-types';

export interface MobileBootstrapInput {
  userId: string;
  email: string;
  displayName: string;
  organizationId: string;
  organizationName: string;
  vertical: Vertical;
  role: UserRole;
  onboarding: { state: 'ready'; organizationId: string };
  unreadNotifications: number;
  now: string;
}

export const MOBILE_SERVER_CAPABILITIES: MobileCapabilities = {
  // Switched on before any phone build was installed. Builds exist now
  // (PM-537), so new behavior ships as new routes. Gates the decision route and controls
  // (POST /api/mobile/review/[source]/[id], lib/review/decide.ts) -- never the
  // queue read (GET /api/mobile/review, GET /api/mobile/review/[source]/[id]).
  review_decision: true,
  atomic_scan_commit: true,
  atomic_receiving: true,
  push_ios: true,
  request_actions: true,
  internal_transfer: true,
  web_handoff: true,
  invoice_approval: true,
  // ON deliberately, now that the room-scoped create path this flag was
  // waiting on exists. The name is historical; what it means today is "the
  // phone may capture items into the room on screen": it gates the
  // handheld's item-create seam end to end -- POST /api/mobile/inventory
  // (`createItemsInRoom`: same resolveOrCreateCanonical +
  // create_inventory_item seam as the web add, claim-first on the write
  // ledger), the onboarding per-room items step
  // (apps/mobile/app/(onboarding)/confirm.tsx and items.tsx read it to
  // decide the step exists at all), and the Track/scan add-item entry
  // points. The old divergence that kept it off -- a typed item detoured
  // through the receiving check-in seam and landed in the org's Receiving
  // room instead of the room shown on screen -- is gone: typed and scanned
  // adds land in the room the person is standing in.
  onboarding_capture: true,
  // Remove / restore / undo from the item detail. Switched on before any phone
  // build was installed; builds exist now (PM-537), so new behavior ships as new
  // routes. The client default is still false so an older server reads as off.
  item_edit: true,
};

export function buildMobileBootstrap(input: MobileBootstrapInput): MobileBootstrap {
  return {
    apiVersion: MOBILE_API_VERSION,
    user: { id: input.userId, email: input.email, displayName: input.displayName },
    organization: {
      id: input.organizationId,
      name: input.organizationName,
      vertical: input.vertical,
    },
    role: input.role,
    onboarding: input.onboarding,
    capabilities: MOBILE_SERVER_CAPABILITIES,
    unreadNotifications: input.unreadNotifications,
    serverTime: input.now,
  };
}

export function buildMobileOnboardingBootstrap(input: {
  userId: string;
  email: string;
  displayName?: string;
  unreadNotifications: number;
  now: string;
}): MobileBootstrap {
  const storedName = input.displayName?.trim() ?? '';
  const user = {
    id: input.userId,
    email: input.email,
    displayName: storedName === '' ? deriveDisplayName(input.email) : storedName,
  };
  return {
    apiVersion: MOBILE_API_VERSION,
    user,
    organization: null,
    role: null,
    onboarding: { state: 'needs_onboarding', user },
    capabilities: MOBILE_SERVER_CAPABILITIES,
    unreadNotifications: input.unreadNotifications,
    serverTime: input.now,
  };
}

export function deriveDisplayName(email: string): string {
  const localPart = email.split('@')[0]?.trim();
  if (!localPart) return 'ProcureMate user';
  return localPart
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(' ');
}
