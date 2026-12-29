import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceWorkerRegistration } from '../service-worker-registration';

const register = vi.fn();
const getRegistrations = vi.fn();

beforeEach(() => {
  register.mockReset().mockResolvedValue({});
  getRegistrations.mockReset().mockResolvedValue([]);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('location', new URL('https://www.procuremateai.com/inventory'));
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { register, getRegistrations },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

describe('service worker registration', () => {
  it('removes legacy desktop workers without registering a competing cache', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Chrome Electron/43.4.1');
    const unregister = vi.fn().mockResolvedValue(true);
    getRegistrations.mockResolvedValue([{ unregister }]);

    render(<ServiceWorkerRegistration />);

    await waitFor(() => expect(unregister).toHaveBeenCalledOnce());
    expect(register).not.toHaveBeenCalled();
  });

  it('handles a desktop worker cleanup failure without registering another worker', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Chrome Electron/43.4.1');
    const failure = new Error('Cleanup unavailable');
    getRegistrations.mockResolvedValue([{ unregister: vi.fn().mockRejectedValue(failure) }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    render(<ServiceWorkerRegistration />);

    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith('Desktop service worker cleanup failed', failure),
    );
    expect(register).not.toHaveBeenCalled();
  });

  it('registers the same-origin root worker on the canonical host', () => {
    render(<ServiceWorkerRegistration />);
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
  });

  it('does not register on the apex host whose script redirects to www', () => {
    vi.stubGlobal('location', new URL('https://procuremateai.com/inventory'));
    render(<ServiceWorkerRegistration />);
    expect(register).not.toHaveBeenCalled();
  });

  it('supports same-origin preview deployments', () => {
    vi.stubGlobal('location', new URL('https://procuremate-preview.vercel.app'));
    render(<ServiceWorkerRegistration />);
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
  });

  it('does not register in an insecure context', () => {
    vi.stubGlobal('isSecureContext', false);
    render(<ServiceWorkerRegistration />);
    expect(register).not.toHaveBeenCalled();
  });

  it('handles registration rejection and preserves diagnostics', async () => {
    const failure = new DOMException('Script failed to load', 'SecurityError');
    register.mockRejectedValue(failure);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<ServiceWorkerRegistration />);
    await waitFor(() =>
      expect(warn).toHaveBeenCalledWith('Service worker registration failed', failure),
    );
  });

  it('handles offline failure quietly', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    register.mockRejectedValue(new TypeError('Network unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<ServiceWorkerRegistration />);
    await waitFor(() => expect(register).toHaveBeenCalledOnce());
    expect(warn).not.toHaveBeenCalled();
  });
});
