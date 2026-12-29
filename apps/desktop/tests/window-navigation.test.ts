import { describe, expect, it, vi } from 'vitest';
import {
  isRetryableNetworkFailure,
  loadUrlSafely,
  loadUrlWithFallbackSafely,
  runAsyncSafely,
} from '../src/window-navigation';

describe('automatic network recovery eligibility', () => {
  it('recovers from Chromium NETWORK_IO_SUSPENDED reported as -331', () => {
    expect(isRetryableNetworkFailure(-331)).toBe(true);
    expect(
      isRetryableNetworkFailure(
        Object.assign(new Error('network I/O suspended'), {
          code: 'ERR_NETWORK_IO_SUSPENDED',
          errno: -331,
        }),
      ),
    ).toBe(true);
  });

  it.each([-7, -21, -100, -101, -102, -103, -104, -105, -106, -109, -118, -324])(
    'recognizes network failure %i from the event and rejected load promise',
    (errno) => {
      expect(isRetryableNetworkFailure(errno)).toBe(true);
      expect(isRetryableNetworkFailure(Object.assign(new Error('load failed'), { errno }))).toBe(
        true,
      );
    },
  );

  it.each([-2, -3, -20, -22, -30, -107, -110, -200, -202, 0, undefined, null, '-105', {}])(
    'does not automatically repeat unknown, canceled or security failures: %j',
    (failure) => expect(isRetryableNetworkFailure(failure)).toBe(false),
  );

  it.each([-311, -312, -329, -338, -341])(
    'keeps unsafe URL and authentication failure %i manual',
    (errno) => {
      expect(isRetryableNetworkFailure(errno)).toBe(false);
      expect(isRetryableNetworkFailure(Object.assign(new Error('load failed'), { errno }))).toBe(
        false,
      );
    },
  );
});

describe('safe window navigation', () => {
  it.each([{ errno: -3 }, { code: '', errno: -3 }])(
    'does not recover over an errno-only Electron cancellation: %j',
    async (details) => {
      const target = {
        loadURL: vi
          .fn()
          .mockRejectedValueOnce(Object.assign(new Error('canceled'), details))
          .mockResolvedValue(undefined),
      };
      const failure = vi.fn();
      loadUrlWithFallbackSafely(
        target,
        'http://127.0.0.1:47615/setup#assertion=new',
        'https://app.test/camera/connect',
        failure,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(target.loadURL).toHaveBeenCalledOnce();
      expect(failure).not.toHaveBeenCalled();
    },
  );

  it('still recovers from an unnamed real navigation failure', async () => {
    const refused = Object.assign(new Error('failed'), { code: '', errno: -2 });
    const target = { loadURL: vi.fn().mockRejectedValueOnce(refused).mockResolvedValue(undefined) };
    const failure = vi.fn();
    loadUrlWithFallbackSafely(
      target,
      'http://127.0.0.1:47615/setup',
      'https://app.test/camera/connect',
      failure,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(target.loadURL).toHaveBeenCalledTimes(2);
    expect(failure).toHaveBeenCalledWith('primary', refused);
  });

  it('keeps failures in separate windows independent', async () => {
    let rejectFirst!: (error: Error) => void;
    const first = {
      loadURL: vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      ),
    };
    const second = { loadURL: vi.fn().mockResolvedValue(undefined) };
    const firstFailure = vi.fn();
    const secondFailure = vi.fn();
    const refused = new Error('refused');
    loadUrlSafely(first, 'https://app.test/first', firstFailure);
    loadUrlSafely(second, 'https://app.test/second', secondFailure);
    rejectFirst(refused);
    await vi.waitFor(() => expect(firstFailure).toHaveBeenCalledWith(refused));
    expect(secondFailure).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'ignores an old failure after a signed handoff (newer cancelled: %s)',
    async (cancelled) => {
      let rejectOld!: (error: Error) => void;
      const target = {
        loadURL: vi
          .fn()
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectOld = reject;
              }),
          )
          .mockImplementationOnce(() =>
            cancelled
              ? Promise.reject(Object.assign(new Error('cancelled'), { code: '', errno: -3 }))
              : Promise.resolve(undefined),
          ),
      };
      const failure = vi.fn();
      loadUrlWithFallbackSafely(
        target,
        'http://127.0.0.1:47615/setup',
        'https://app.test/camera/connect',
        failure,
      );
      loadUrlWithFallbackSafely(
        target,
        'http://127.0.0.1:47615/setup#assertion=new',
        'https://app.test/camera/connect',
        failure,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      rejectOld(Object.assign(new Error('late failure'), { code: 'ERR_FAILED', errno: -2 }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(target.loadURL).toHaveBeenCalledTimes(2);
      expect(failure).not.toHaveBeenCalled();
    },
  );

  it('does not run fallback over a new navigation started by the failure handler', async () => {
    const target = {
      loadURL: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined),
    };
    loadUrlWithFallbackSafely(
      target,
      'http://127.0.0.1:47615/setup',
      'https://app.test/obsolete-fallback',
      () => {
        loadUrlSafely(target, 'https://app.test/new-destination', vi.fn());
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(target.loadURL).toHaveBeenCalledTimes(2);
    expect(target.loadURL).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:47615/setup');
    expect(target.loadURL).toHaveBeenNthCalledWith(2, 'https://app.test/new-destination');
  });
  it('does not reopen cloud setup when a handoff replaces the local navigation', async () => {
    const target = {
      loadURL: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('replaced'), { code: 'ERR_ABORTED' })),
    };
    const failure = vi.fn();
    loadUrlWithFallbackSafely(
      target,
      'http://127.0.0.1:47615/setup',
      'https://www.procuremateai.com/camera/connect',
      failure,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(target.loadURL).toHaveBeenCalledOnce();
    expect(failure).not.toHaveBeenCalled();
  });
  it('consumes a rejected existing-window reload', async () => {
    const refused = new Error('ERR_CONNECTION_REFUSED');
    const target = { loadURL: vi.fn().mockRejectedValue(refused) };
    const failure = vi.fn();

    loadUrlSafely(target, 'http://127.0.0.1:47615/setup', failure);
    await vi.waitFor(() => expect(failure).toHaveBeenCalledWith(refused));

    expect(target.loadURL).toHaveBeenCalledOnce();
  });

  it('observes both a refused localhost setup load and an offline cloud fallback', async () => {
    const localFailure = new Error('ERR_CONNECTION_REFUSED');
    const cloudFailure = new Error('ERR_INTERNET_DISCONNECTED');
    const target = {
      loadURL: vi.fn().mockRejectedValueOnce(localFailure).mockRejectedValueOnce(cloudFailure),
    };
    const failure = vi.fn();

    loadUrlWithFallbackSafely(
      target,
      'http://127.0.0.1:47615/setup',
      'https://www.procuremateai.com/camera/connect',
      failure,
    );
    await vi.waitFor(() => expect(failure).toHaveBeenCalledTimes(2));

    expect(target.loadURL).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:47615/setup');
    expect(target.loadURL).toHaveBeenNthCalledWith(
      2,
      'https://www.procuremateai.com/camera/connect',
    );
    expect(failure).toHaveBeenNthCalledWith(1, 'primary', localFailure);
    expect(failure).toHaveBeenNthCalledWith(2, 'fallback', cloudFailure);
  });

  it('also contains a synchronous navigation throw', () => {
    const failure = new Error('window destroyed');
    const target = {
      loadURL: vi.fn((): Promise<unknown> => {
        throw failure;
      }),
    };
    const onFailure = vi.fn();

    loadUrlSafely(target, 'https://www.procuremateai.com/dashboard', onFailure);

    expect(onFailure).toHaveBeenCalledWith(failure);
  });

  it('consumes a rejected external-link action', async () => {
    const failure = new Error('No application is associated with this URL');
    const onFailure = vi.fn();

    runAsyncSafely(() => Promise.reject(failure), onFailure);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledWith(failure));
  });
});
