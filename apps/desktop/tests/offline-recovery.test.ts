import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRetryableNetworkFailure } from '../src/window-navigation';

const html = readFileSync(path.resolve(__dirname, '../static/offline.html'), 'utf8');
const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
if (!script) throw new Error('The packaged offline page has no recovery script');

function openOfflinePage(automatic = true, online = true) {
  const navigate = vi.fn();
  const link = Object.assign(new EventTarget(), {
    href: 'https://www.procuremateai.com/dashboard',
    click(this: EventTarget & { href: string }) {
      this.dispatchEvent(new Event('click'));
      navigate(this.href);
    },
  });
  const window = Object.assign(new EventTarget(), {
    location: {
      search: `?retry=${encodeURIComponent('https://www.procuremateai.com/camera')}${automatic ? '&automatic=1' : ''}`,
    },
  });
  const navigator = { onLine: online };
  const message = { textContent: '' };
  runInNewContext(script!, {
    window,
    navigator,
    document: { getElementById: (id: string) => (id === 'retry' ? link : message) },
    URLSearchParams,
    setInterval,
    clearInterval,
  });
  return { navigate, window, navigator, link };
}

describe('packaged offline page recovery', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('retries the failed route when connectivity returns, without another click', () => {
    const page = openOfflinePage(true, false);
    vi.advanceTimersByTime(90_000);
    expect(page.navigate).not.toHaveBeenCalled();
    page.navigator.onLine = true;
    page.window.dispatchEvent(new Event('online'));
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith('https://www.procuremateai.com/camera');
  });

  it('also recovers when internet already returned before the offline page loaded', () => {
    const page = openOfflinePage();
    vi.advanceTimersByTime(29_999);
    expect(page.navigate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith('https://www.procuremateai.com/camera');
  });

  it('recovers a suspended network navigation without requiring a new online event or click', () => {
    const page = openOfflinePage(isRetryableNetworkFailure(-331));
    vi.advanceTimersByTime(29_999);
    expect(page.navigate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith('https://www.procuremateai.com/camera');
    page.window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(90_000);
    expect(page.navigate).toHaveBeenCalledTimes(1);
  });

  it('makes only one attempt when online events and the timer overlap', () => {
    const page = openOfflinePage();
    page.window.dispatchEvent(new Event('online'));
    page.window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(90_000);
    expect(page.navigate).toHaveBeenCalledTimes(1);
  });

  it('leaves certificate, crash and other non-network recovery pages manual', () => {
    const page = openOfflinePage(false);
    page.window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(90_000);
    expect(page.navigate).not.toHaveBeenCalled();
    page.link.click();
    expect(page.navigate).toHaveBeenCalledExactlyOnceWith('https://www.procuremateai.com/camera');
  });

  it('does not retry over a manual recovery already in flight', () => {
    const page = openOfflinePage();
    page.link.click();
    page.window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(90_000);
    expect(page.navigate).toHaveBeenCalledTimes(1);
  });

  it.each(['beforeunload', 'pagehide'])(
    'stops on %s before a replacement page finishes',
    (event) => {
      const page = openOfflinePage();
      page.window.dispatchEvent(new Event(event));
      page.window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(90_000);
      expect(page.navigate).not.toHaveBeenCalled();
    },
  );
});
