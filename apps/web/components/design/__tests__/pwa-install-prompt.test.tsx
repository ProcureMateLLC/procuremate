import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { PwaInstallPrompt } from '../pwa-install-prompt';

/**
 * The load-bearing guarantee for Phase 0: this affordance must render NOTHING on
 * desktop (and anywhere it isn't installable), so the desktop app shell stays
 * pixel-identical. These tests pin that contract.
 */

function mockMatchMedia(matches: (query: string) => boolean) {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: matches(query),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage?.clear();
});

describe('PwaInstallPrompt', () => {
  it('renders nothing on a desktop viewport (no mobile match, no install event)', () => {
    // Desktop: the mobile breakpoint never matches and display-mode isn't standalone.
    mockMatchMedia((q) => q.includes('standalone') && false);
    const { container } = render(<PwaInstallPrompt />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when already installed (standalone display mode)', () => {
    mockMatchMedia((q) => q.includes('display-mode: standalone'));
    const { container } = render(<PwaInstallPrompt />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing on mobile until the browser offers installation', () => {
    // Mobile viewport, not standalone, but no beforeinstallprompt fired and not iOS.
    Object.defineProperty(window.navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 14) Chrome/120',
      configurable: true,
    });
    mockMatchMedia((q) => q.includes('max-width'));
    const { container } = render(<PwaInstallPrompt />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the Add to Home Screen hint on iOS Safari (mobile, not installed)', () => {
    Object.defineProperty(window.navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari',
      configurable: true,
    });
    mockMatchMedia((q) => q.includes('max-width'));
    const { getByText } = render(<PwaInstallPrompt />);
    expect(getByText(/Add to Home Screen/i)).toBeInTheDocument();
  });
});
