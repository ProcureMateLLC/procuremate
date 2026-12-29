import type { WebPreferences } from 'electron';

export const DEFAULT_AUTH_ORIGIN = 'https://abcdefghijklmnopqrst.supabase.co';

const PUBLIC_WEBSITE_PATHS = new Set([
  '/pricing',
  '/desktop',
  '/security',
  '/privacy',
  '/terms',
  '/billing-terms',
]);

const DESKTOP_DEEP_LINK_ROOTS = new Set([
  '/ai',
  '/buy',
  '/camera',
  '/dashboard',
  '/history',
  '/inventory',
  '/locations',
  '/onboarding',
  '/orders',
  '/readme',
  '/receiving',
  '/reports',
  '/requests',
  '/restock',
  '/savings',
  '/settings',
  '/setup',
  '/timeline',
]);

export const secureWebPreferences: Readonly<WebPreferences> = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  spellcheck: true,
};

export function isTrustedNavigation(target: string, appOrigin: string): boolean {
  try {
    const url = new URL(target);
    return !url.username && !url.password && url.origin === new URL(appOrigin).origin;
  } catch {
    return false;
  }
}

/** Keep product routes in-app; canonical aliases never gain IPC access. */
export function resolveProductNavigation(target: string, appOrigin: string): string | null {
  try {
    const url = new URL(target);
    const app = new URL(appOrigin);
    if (url.username || url.password) return null;
    const productionOrigins = ['https://procuremateai.com', 'https://www.procuremateai.com'];
    if (
      url.origin !== app.origin &&
      (!productionOrigins.includes(url.origin) || !productionOrigins.includes(app.origin))
    )
      return null;
    if (url.pathname === '/') {
      // The hosted homepage preserves callbacks from an older Site URL setting.
      // Keep that recovery path without ever rendering the website in Desktop.
      return url.searchParams.get('code')
        ? `${app.origin}/auth/callback${url.search}${url.hash}`
        : `${app.origin}/dashboard`;
    }
    if (PUBLIC_WEBSITE_PATHS.has(url.pathname.replace(/\/+$/, ''))) return null;
    return `${app.origin}${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

export function isTrustedIpcSender(target: string, appOrigin: string): boolean {
  return isTrustedNavigation(target, appOrigin);
}

/**
 * Camera setup completes a signed navigation loop in the application window.
 * The origin-gated preload exposes no native IPC on the loopback pages.
 */
export function isTrustedCameraSetupNavigation(
  target: string,
  appOrigin: string,
  bridgePort: number,
): boolean {
  try {
    const url = new URL(target);
    if (url.origin === new URL(appOrigin).origin) {
      return resolveProductNavigation(target, appOrigin) === url.href;
    }
    return (
      url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === String(bridgePort)
    );
  } catch {
    return false;
  }
}

export type CameraSetupNavigationAction = 'allow' | 'product' | 'oauth' | 'external' | 'deny';

/**
 * Keep the setup window on its two unprivileged application origins while
 * returning unsupported OAuth to email sign-in. The OAuth check must
 * precede the generic HTTPS case or a logged-out setup journey escapes to the
 * system browser and cannot establish the desktop session cookie.
 */
export function classifyCameraSetupNavigation(
  target: string,
  appOrigin: string,
  authOrigin: string,
  bridgePort: number,
): CameraSetupNavigationAction {
  if (isTrustedNavigation(target, appOrigin)) {
    const product = resolveProductNavigation(target, appOrigin);
    if (!product) return 'external';
    if (product !== new URL(target).href) return 'product';
    const pathname = new URL(target).pathname.replace(/\/$/, '');
    // These are the setup page's exits, not part of the signed local/cloud loop.
    if (pathname === '/camera' || pathname === '/locations' || pathname === '/inventory') {
      return 'product';
    }
  }
  if (isTrustedCameraSetupNavigation(target, appOrigin, bridgePort)) return 'allow';
  if (isTrustedOAuthStart(target, authOrigin)) return 'oauth';
  if (isSafeExternalUrl(target)) return 'external';
  return 'deny';
}

export function resolveAppDeepLink(
  target: string,
  appOrigin: string,
  protocol: string,
): string | null {
  try {
    const deepLink = new URL(target);
    if (deepLink.protocol !== `${protocol}:`) return null;

    const requestedPath = deepLink.searchParams.get('path') ?? '/dashboard';
    if (!requestedPath.startsWith('/')) return null;

    const resolved = new URL(requestedPath, appOrigin);
    const root = `/${resolved.pathname.split('/').find(Boolean) ?? ''}`;
    if (!DESKTOP_DEEP_LINK_ROOTS.has(root)) return null;
    return isTrustedNavigation(resolved.toString(), appOrigin) ? resolved.toString() : null;
  } catch {
    return null;
  }
}

export function findAppDeepLink(args: readonly string[], protocol: string): string | null {
  for (const value of args) {
    try {
      if (new URL(value).protocol === `${protocol}:`) return value;
    } catch {
      // Command-line arguments that are not URLs are expected here.
    }
  }
  return null;
}

export function isSafeExternalUrl(target: string): boolean {
  try {
    const protocol = new URL(target).protocol;
    return protocol === 'https:' || protocol === 'mailto:';
  } catch {
    return false;
  }
}

export function isTrustedOAuthStart(target: string, authOrigin: string): boolean {
  try {
    const url = new URL(target);
    const configuredAuth = new URL(authOrigin);
    return (
      url.protocol === 'https:' &&
      configuredAuth.protocol === 'https:' &&
      url.origin === configuredAuth.origin &&
      url.pathname === '/auth/v1/authorize'
    );
  } catch {
    return false;
  }
}

export function isAllowedPermission(permission: string): boolean {
  return permission === 'media' || permission === 'notifications';
}

export interface PermissionRequestContext {
  isMainFrame: boolean;
  requestingUrl?: string;
  securityOrigin?: string;
  embeddingOrigin?: string;
}

export function isAllowedPermissionRequest(
  permission: string,
  appOrigin: string,
  details: PermissionRequestContext,
): boolean {
  if (!isAllowedPermission(permission) || !details.isMainFrame || !details.requestingUrl) {
    return false;
  }
  if (!isTrustedNavigation(details.requestingUrl, appOrigin)) return false;
  if (
    details.securityOrigin !== undefined &&
    !isTrustedNavigation(details.securityOrigin, appOrigin)
  ) {
    return false;
  }
  if (
    details.embeddingOrigin !== undefined &&
    !isTrustedNavigation(details.embeddingOrigin, appOrigin)
  ) {
    return false;
  }
  return true;
}

type DeepLinkDelivery = (destination: string) => boolean;
export type DeepLinkHandlingResult = 'invalid' | 'queued' | 'delivered';

/**
 * Keeps the latest valid deep link until the main product window can accept it.
 * Taking the pending destination before delivery makes a successful flush one-shot.
 */
export class DeepLinkCoordinator {
  private pendingDestination: string | null = null;

  constructor(
    private readonly appOrigin: string,
    private readonly protocol: string,
  ) {}

  handle(target: string, deliver: DeepLinkDelivery): DeepLinkHandlingResult {
    const destination = resolveAppDeepLink(target, this.appOrigin, this.protocol);
    if (!destination) return 'invalid';
    if (deliver(destination)) {
      this.pendingDestination = null;
      return 'delivered';
    }
    this.pendingDestination = destination;
    return 'queued';
  }

  flush(deliver: DeepLinkDelivery): boolean {
    const destination = this.pendingDestination;
    if (!destination) return false;

    this.pendingDestination = null;
    if (deliver(destination)) return true;

    // Preserve a newer link if delivery itself caused one to be queued.
    this.pendingDestination ??= destination;
    return false;
  }
}
