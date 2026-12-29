export interface UrlLoadTarget {
  loadURL(url: string): Promise<unknown>;
}

export type NavigationStage = 'primary' | 'fallback';

const currentNavigations = new WeakMap<UrlLoadTarget, symbol>();

// Chromium net errors: temporary transport failures only. TLS/certificate,
// blocked requests, cancellation and generic failures require manual recovery.
const retryableNetworkErrors = new Set([
  -7, -21, -100, -101, -102, -103, -104, -105, -106, -109, -118, -324, -331,
]);

export function isRetryableNetworkFailure(error: unknown): boolean {
  const code =
    typeof error === 'number'
      ? error
      : error && typeof error === 'object' && 'errno' in error
        ? error.errno
        : undefined;
  return typeof code === 'number' && retryableNetworkErrors.has(code);
}

/** Observe both synchronous throws and asynchronous Electron action failures. */
export function runAsyncSafely(
  action: () => Promise<unknown>,
  onFailure: (error: unknown) => void,
): void {
  try {
    void action().catch(onFailure);
  } catch (error) {
    onFailure(error);
  }
}

/** Observe both synchronous and asynchronous Electron navigation failures. */
export function loadUrlSafely(
  target: UrlLoadTarget,
  url: string,
  onFailure: (error: unknown) => void,
): void {
  const navigation = Symbol();
  currentNavigations.set(target, navigation);
  runAsyncSafely(
    () => target.loadURL(url),
    (error) => {
      // Electron can settle an older load after its replacement has opened.
      // Only the current request may report a failure or start recovery.
      if (currentNavigations.get(target) !== navigation) return;
      // A signed handoff or a second click can replace a pending navigation.
      // Its cancellation must not send the current page back into recovery.
      // Windows can leave code empty for Chromium ERR_ABORTED, including when
      // setup removes its signed fragment with a same-document navigation.
      if (
        error &&
        typeof error === 'object' &&
        (('code' in error && error.code === 'ERR_ABORTED') ||
          ('errno' in error && error.errno === -3))
      ) {
        return;
      }
      onFailure(error);
    },
  );
}

/** Load a recovery URL after a failed primary navigation without leaking either rejection. */
export function loadUrlWithFallbackSafely(
  target: UrlLoadTarget,
  primaryUrl: string,
  fallbackUrl: string,
  onFailure: (stage: NavigationStage, error: unknown) => void,
): void {
  loadUrlSafely(target, primaryUrl, (primaryError) => {
    const navigation = currentNavigations.get(target);
    onFailure('primary', primaryError);
    if (currentNavigations.get(target) !== navigation) return;
    loadUrlSafely(target, fallbackUrl, (fallbackError) => {
      onFailure('fallback', fallbackError);
    });
  });
}
