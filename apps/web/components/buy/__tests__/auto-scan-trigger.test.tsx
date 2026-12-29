import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoScanTrigger } from '../auto-scan-trigger';

const router = { refresh: vi.fn() };
const fetchMock = vi.fn<typeof fetch>();
vi.mock('next/navigation', () => ({ useRouter: () => router }));

beforeEach(() => {
  router.refresh.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AutoScanTrigger', () => {
  it('does not refresh navigation when automatic research is unavailable', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    render(<AutoScanTrigger shouldAutoScan />);
    await waitFor(() => expect(screen.queryByText(/Scanning your inventory/)).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it('refreshes successful research so persisted recommendations are visible', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    render(<AutoScanTrigger shouldAutoScan />);
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/Scanning your inventory/)).toBeNull();
  });

  it('settles a network failure without refreshing or an unhandled rejection', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<AutoScanTrigger shouldAutoScan />);
    await waitFor(() => expect(screen.queryByText(/Scanning your inventory/)).toBeNull());
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it('does not refresh a later page after leaving while research is pending', async () => {
    let complete!: (response: Response) => void;
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const view = render(<AutoScanTrigger shouldAutoScan />);
    view.unmount();
    await act(async () => {
      complete(new Response(null, { status: 200 }));
      await Promise.resolve();
    });
    expect(router.refresh).not.toHaveBeenCalled();
  });
});
