import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTH_ORIGIN,
  DeepLinkCoordinator,
  classifyCameraSetupNavigation,
  resolveProductNavigation,
  findAppDeepLink,
  isAllowedPermission,
  isAllowedPermissionRequest,
  isSafeExternalUrl,
  isTrustedCameraSetupNavigation,
  isTrustedIpcSender,
  isTrustedNavigation,
  isTrustedOAuthStart,
  resolveAppDeepLink,
  secureWebPreferences,
} from '../src/security';

describe('desktop security policy', () => {
  it('routes the website home to the product entry for either production origin', () => {
    const origin = 'https://www.procuremateai.com';
    for (const host of [origin, 'https://procuremateai.com']) {
      for (const suffix of ['/', '/?from=signout', '/#top']) {
        expect(resolveProductNavigation(`${host}${suffix}`, origin)).toBe(`${origin}/dashboard`);
      }
    }
  });

  it('preserves the root OAuth recovery callback without loading the website homepage', () => {
    const origin = 'https://www.procuremateai.com';
    const query = '?code=fixture-code&state=fixture-state&next=%2Finventory';
    for (const host of [origin, 'https://procuremateai.com']) {
      expect(resolveProductNavigation(`${host}/${query}`, origin)).toBe(
        `${origin}/auth/callback${query}`,
      );
    }
    expect(resolveProductNavigation(`${origin}/?code=`, origin)).toBe(`${origin}/dashboard`);
  });

  it.each(['/pricing', '/desktop', '/security', '/privacy', '/terms', '/billing-terms'])(
    'keeps the public %s page out of the product and camera setup windows',
    (path) => {
      const origin = 'https://www.procuremateai.com';
      for (const suffix of [path, `${path}/?source=desktop#details`]) {
        const target = `${origin}${suffix}`;
        expect(resolveProductNavigation(target, origin)).toBeNull();
        expect(isTrustedCameraSetupNavigation(target, origin, 47615)).toBe(false);
        expect(classifyCameraSetupNavigation(target, origin, DEFAULT_AUTH_ORIGIN, 47615)).toBe(
          'external',
        );
      }
    },
  );

  it('keeps authentication and product routes in the app without expanding IPC trust', () => {
    const origin = 'https://www.procuremateai.com';
    for (const path of [
      '/login',
      '/signup',
      '/auth/callback?code=test',
      '/onboarding',
      '/invite/accept',
      '/camera/download',
    ]) {
      expect(resolveProductNavigation(`${origin}${path}`, origin)).toBe(`${origin}${path}`);
    }
    expect(isTrustedIpcSender('https://procuremateai.com/dashboard', origin)).toBe(false);
    // Permission securityOrigin values have no route; path routing must not change origin trust.
    expect(isTrustedNavigation(origin, origin)).toBe(true);
    expect(classifyCameraSetupNavigation(`${origin}/`, origin, DEFAULT_AUTH_ORIGIN, 47615)).toBe(
      'product',
    );
  });

  it('keeps product popups and canonical-domain links inside the desktop app', () => {
    const origin = 'https://www.procuremateai.com';
    expect(resolveProductNavigation(`${origin}/inventory?room=one`, origin)).toBe(
      `${origin}/inventory?room=one`,
    );
    expect(resolveProductNavigation('https://procuremateai.com/settings#team', origin)).toBe(
      `${origin}/settings#team`,
    );
    for (const url of [
      'https://procuremateai.com.evil.test/dashboard',
      'https://user:pass@procuremateai.com/dashboard',
      'http://procuremateai.com/dashboard',
      'https://procuremateai.com:8443/dashboard',
    ]) {
      expect(resolveProductNavigation(url, origin)).toBeNull();
    }
    expect(
      resolveProductNavigation('https://procuremateai.com/dashboard', 'http://localhost:3000'),
    ).toBeNull();
  });
  it('keeps the renderer isolated and sandboxed', () => {
    expect(secureWebPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
    });
  });

  it('allows only the ProcureMate application origin in the product window', () => {
    const origin = 'https://www.procuremateai.com';
    expect(isTrustedNavigation(`${origin}/inventory`, origin)).toBe(true);
    expect(isTrustedNavigation('https://procuremateai.com.evil.example/inventory', origin)).toBe(
      false,
    );
    expect(isTrustedNavigation('javascript:alert(1)', origin)).toBe(false);
  });

  it('authorizes IPC only from the configured product origin', () => {
    const origin = 'https://www.procuremateai.com';
    expect(isTrustedIpcSender(`${origin}/camera`, origin)).toBe(true);
    expect(isTrustedIpcSender('https://evil.example/camera', origin)).toBe(false);
    expect(isTrustedIpcSender('', origin)).toBe(false);
  });

  it('keeps the unprivileged camera setup window on ProcureMate and the exact bridge', () => {
    const origin = 'https://www.procuremateai.com';
    expect(isTrustedCameraSetupNavigation(`${origin}/camera/connect`, origin, 47615)).toBe(true);
    expect(isTrustedCameraSetupNavigation('http://127.0.0.1:47615/setup', origin, 47615)).toBe(
      true,
    );
    expect(isTrustedCameraSetupNavigation('http://localhost:47615/setup', origin, 47615)).toBe(
      false,
    );
    expect(isTrustedCameraSetupNavigation('http://127.0.0.1:47616/setup', origin, 47615)).toBe(
      false,
    );
    expect(isTrustedCameraSetupNavigation('https://evil.example/setup', origin, 47615)).toBe(false);
  });

  it('recognizes unsupported setup OAuth before the external-link fallback', () => {
    const origin = 'https://www.procuremateai.com';
    const authOrigin = DEFAULT_AUTH_ORIGIN;

    expect(
      classifyCameraSetupNavigation(`${origin}/camera/connect`, origin, authOrigin, 47615),
    ).toBe('allow');
    expect(
      classifyCameraSetupNavigation('http://127.0.0.1:47615/setup', origin, authOrigin, 47615),
    ).toBe('allow');
    expect(
      classifyCameraSetupNavigation(
        `${authOrigin}/auth/v1/authorize?provider=google`,
        origin,
        authOrigin,
        47615,
      ),
    ).toBe('oauth');
    expect(
      classifyCameraSetupNavigation('https://docs.example.com/help', origin, authOrigin, 47615),
    ).toBe('external');
    expect(
      classifyCameraSetupNavigation(
        'file:///C:/Windows/System32/calc.exe',
        origin,
        authOrigin,
        47615,
      ),
    ).toBe('deny');
  });

  it('returns camera setup exits to the main product without moving the handoff', () => {
    const origin = 'https://www.procuremateai.com';
    for (const path of ['/camera', '/camera?tab=review', '/locations', '/inventory']) {
      expect(
        classifyCameraSetupNavigation(`${origin}${path}`, origin, DEFAULT_AUTH_ORIGIN, 47615),
      ).toBe('product');
    }
    for (const path of ['/camera/connect?pair=123', '/login', '/auth/callback?code=123']) {
      expect(
        classifyCameraSetupNavigation(`${origin}${path}`, origin, DEFAULT_AUTH_ORIGIN, 47615),
      ).toBe('allow');
    }
    expect(
      classifyCameraSetupNavigation(
        'https://evil.example/camera',
        origin,
        DEFAULT_AUTH_ORIGIN,
        47615,
      ),
    ).toBe('external');
  });

  it('limits external navigation and permissions', () => {
    expect(isSafeExternalUrl('https://stripe.com')).toBe(true);
    expect(isSafeExternalUrl('mailto:help@procuremateai.com')).toBe(true);
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedPermission('media')).toBe(true);
    expect(isAllowedPermission('notifications')).toBe(true);
    expect(isAllowedPermission('geolocation')).toBe(false);
  });

  it('grants permissions only to the trusted top-level application frame', () => {
    const origin = 'https://www.procuremateai.com';

    expect(
      isAllowedPermissionRequest('media', origin, {
        isMainFrame: true,
        requestingUrl: `${origin}/camera`,
        securityOrigin: origin,
      }),
    ).toBe(true);
    expect(
      isAllowedPermissionRequest('notifications', origin, {
        isMainFrame: true,
        requestingUrl: `${origin}/dashboard`,
      }),
    ).toBe(true);
    expect(
      isAllowedPermissionRequest('media', origin, {
        isMainFrame: false,
        requestingUrl: 'https://evil.example/frame',
        securityOrigin: 'https://evil.example',
        embeddingOrigin: origin,
      }),
    ).toBe(false);
    expect(
      isAllowedPermissionRequest('media', origin, {
        isMainFrame: true,
        requestingUrl: `${origin}/camera`,
        securityOrigin: 'https://evil.example',
      }),
    ).toBe(false);
    expect(
      isAllowedPermissionRequest('media', origin, {
        isMainFrame: true,
        requestingUrl: `${origin}/camera`,
        embeddingOrigin: 'https://evil.example',
      }),
    ).toBe(false);
    expect(
      isAllowedPermissionRequest('media', origin, {
        isMainFrame: true,
        requestingUrl: `${origin}/camera`,
        securityOrigin: '',
      }),
    ).toBe(false);
    expect(
      isAllowedPermissionRequest('geolocation', origin, {
        isMainFrame: true,
        requestingUrl: `${origin}/dashboard`,
      }),
    ).toBe(false);
  });

  it('recognizes only the configured Supabase OAuth authorize endpoint as an auth start', () => {
    const authOrigin = DEFAULT_AUTH_ORIGIN;
    expect(DEFAULT_AUTH_ORIGIN).toBe('https://abcdefghijklmnopqrst.supabase.co');
    expect(
      isTrustedOAuthStart(
        'https://abcdefghijklmnopqrst.supabase.co/auth/v1/authorize?provider=google',
        authOrigin,
      ),
    ).toBe(true);
    expect(
      isTrustedOAuthStart('https://abcdefghijklmnopqrst.supabase.co/rest/v1/users', authOrigin),
    ).toBe(false);
    expect(
      isTrustedOAuthStart('https://evil-project.supabase.co/auth/v1/authorize', authOrigin),
    ).toBe(false);
    expect(
      isTrustedOAuthStart('https://supabase.co.evil.example/auth/v1/authorize', authOrigin),
    ).toBe(false);
    expect(
      isTrustedOAuthStart(
        'https://auth.procuremate.example/auth/v1/authorize?provider=google',
        'https://auth.procuremate.example',
      ),
    ).toBe(true);
    expect(
      isTrustedOAuthStart(
        'http://auth.procuremate.example/auth/v1/authorize?provider=google',
        'http://auth.procuremate.example',
      ),
    ).toBe(false);
    expect(
      isTrustedOAuthStart('procuremate://auth/v1/authorize?provider=google', 'procuremate://auth'),
    ).toBe(false);
  });

  it('resolves only same-origin desktop deep links after URL canonicalization', () => {
    const origin = 'https://www.procuremateai.com';

    expect(
      resolveAppDeepLink(
        `procuremate://open?path=${encodeURIComponent('/inventory?tab=needs_review')}`,
        origin,
        'procuremate',
      ),
    ).toBe(`${origin}/inventory?tab=needs_review`);
    expect(resolveAppDeepLink('procuremate://open', origin, 'procuremate')).toBe(
      `${origin}/dashboard`,
    );
    expect(
      resolveAppDeepLink(
        `procuremate://open?path=${encodeURIComponent('/\\\\evil.example')}`,
        origin,
        'procuremate',
      ),
    ).toBeNull();
    expect(
      resolveAppDeepLink('procuremate://open?path=//evil.example', origin, 'procuremate'),
    ).toBeNull();
    expect(
      resolveAppDeepLink('procuremate://open?path=inventory', origin, 'procuremate'),
    ).toBeNull();
    expect(
      resolveAppDeepLink(
        'procuremate://open?path=/auth/callback%3Fcode%3Done',
        origin,
        'procuremate',
      ),
    ).toBeNull();
    expect(
      resolveAppDeepLink('procuremate://open?path=/api/agent-release', origin, 'procuremate'),
    ).toBeNull();
    expect(resolveAppDeepLink('procuremate://open?path=/login', origin, 'procuremate')).toBeNull();
    expect(resolveAppDeepLink('other://open?path=/inventory', origin, 'procuremate')).toBeNull();
  });

  it('finds a cold-start deep link among ordinary Electron arguments', () => {
    expect(
      findAppDeepLink(
        ['C:\\Program Files\\ProcureMate\\ProcureMate.exe', '--background', 'ProcureMate://open'],
        'procuremate',
      ),
    ).toBe('ProcureMate://open');
    expect(findAppDeepLink(['ProcureMate.exe', '--background'], 'procuremate')).toBeNull();
  });

  it('defers a macOS open-url before readiness and flushes it exactly once', () => {
    const origin = 'https://www.procuremateai.com';
    const coordinator = new DeepLinkCoordinator(origin, 'procuremate');
    const navigations: string[] = [];

    expect(
      coordinator.handle(
        `procuremate://open?path=${encodeURIComponent('/inventory?tab=needs_review')}`,
        () => false,
      ),
    ).toBe('queued');
    expect(
      coordinator.flush((destination) => {
        navigations.push(destination);
        return true;
      }),
    ).toBe(true);
    expect(coordinator.flush(() => true)).toBe(false);
    expect(navigations).toEqual([`${origin}/inventory?tab=needs_review`]);
  });

  it('keeps the latest valid early second-instance link without queuing malformed input', () => {
    const origin = 'https://www.procuremateai.com';
    const coordinator = new DeepLinkCoordinator(origin, 'procuremate');
    const navigations: string[] = [];

    expect(coordinator.handle('https://evil.example/', () => false)).toBe('invalid');
    expect(coordinator.handle('procuremate://open?path=/dashboard', () => false)).toBe('queued');
    expect(coordinator.handle('procuremate://open?path=/camera', () => false)).toBe('queued');
    expect(
      coordinator.flush((destination) => {
        navigations.push(destination);
        return true;
      }),
    ).toBe(true);
    expect(navigations).toEqual([`${origin}/camera`]);
  });

  it('discards an older deferred link after a newer link is delivered directly', () => {
    const origin = 'https://www.procuremateai.com';
    const coordinator = new DeepLinkCoordinator(origin, 'procuremate');

    expect(coordinator.handle('procuremate://open?path=/dashboard', () => false)).toBe('queued');
    expect(coordinator.handle('procuremate://open?path=/camera', () => true)).toBe('delivered');
    expect(coordinator.flush(() => true)).toBe(false);
  });
});
