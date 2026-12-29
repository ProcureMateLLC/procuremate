import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { FindStoreButton } from '../find-store-button';
import { UPSTREAM_QUOTA_MESSAGE } from '@/lib/api/upstream-quota';

const refreshMock = vi.fn();
const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), refresh: refreshMock }),
}));
const successMock = vi.fn();
const errorMock = vi.fn();
const infoMock = vi.fn();
const showMock = vi.fn();
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: successMock, error: errorMock, info: infoMock, show: showMock }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  refreshMock.mockReset();
  pushMock.mockReset();
  successMock.mockReset();
  errorMock.mockReset();
  infoMock.mockReset();
  showMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

describe('FindStoreButton', () => {
  it('runs price research for THIS item and refreshes so new stores render', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { offers: [{ vendor: 'ShopA' }] } }),
    });
    render(<FindStoreButton itemId="item-1" />);

    fireEvent.click(screen.getByRole('button', { name: /Research prices/i }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/inventory/item-1/find-prices',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(successMock).toHaveBeenCalled();
    expect(errorMock).not.toHaveBeenCalled();
  });

  it('disables and shows a searching label while the run is in flight', async () => {
    fetchMock.mockReturnValue(new Promise(() => undefined));
    render(<FindStoreButton itemId="item-1" />);

    fireEvent.click(screen.getByRole('button', { name: /Research prices/i }));

    const btn = await screen.findByRole('button', { name: /Researching prices/i });
    expect(btn).toBeDisabled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('surfaces the real server error, never a fabricated success', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: () =>
        Promise.resolve({
          ok: false,
          error: { message: 'Price research is not configured yet (missing TAVILY_API_KEY)' },
        }),
    });
    render(<FindStoreButton itemId="item-1" />);

    fireEvent.click(screen.getByRole('button', { name: /Research prices/i }));

    await waitFor(() =>
      expect(errorMock).toHaveBeenCalledWith(
        'Price research is not configured yet (missing TAVILY_API_KEY)',
      ),
    );
    expect(refreshMock).not.toHaveBeenCalled();
    // Button returns to its idle label so the user can retry.
    expect(screen.getByRole('button', { name: /Research prices/i })).toBeEnabled();
  });

  it('guides upstream quota failures to vendor settings without retrying or refreshing', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: () =>
        Promise.resolve({
          ok: false,
          error: { message: UPSTREAM_QUOTA_MESSAGE, code: 'upstream_quota' },
        }),
    });
    render(<FindStoreButton itemId="item-1" />);

    fireEvent.click(screen.getByRole('button', { name: /Research prices/i }));

    await waitFor(() => expect(showMock).toHaveBeenCalledOnce());
    expect(refreshMock).not.toHaveBeenCalled();
    expect(JSON.stringify(showMock.mock.calls)).not.toMatch(/try again|retry/i);

    const toastOptions = showMock.mock.calls[0]?.[0] as {
      title: string;
      action?: { label: string; onClick: () => void };
    };
    expect(toastOptions.title).toBe(UPSTREAM_QUOTA_MESSAGE);
    expect(toastOptions.action?.label).toBe('Add a vendor');

    toastOptions.action?.onClick();
    expect(pushMock).toHaveBeenCalledWith('/settings?tab=vendors');
  });

  it('offers "Search stores" on a quota refusal when the page can run that search', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: () =>
        Promise.resolve({
          ok: false,
          error: { message: UPSTREAM_QUOTA_MESSAGE, code: 'upstream_quota' },
        }),
    });
    const onSearchOtherStores = vi.fn();
    render(<FindStoreButton itemId="item-1" onSearchOtherStores={onSearchOtherStores} />);

    fireEvent.click(screen.getByRole('button', { name: /Research prices/i }));

    await waitFor(() => expect(showMock).toHaveBeenCalledOnce());
    const toastOptions = showMock.mock.calls[0]?.[0] as {
      title: string;
      action?: { label: string; onClick: () => void };
    };
    expect(toastOptions.title).toBe(UPSTREAM_QUOTA_MESSAGE);
    expect(toastOptions.action?.label).toBe('Search stores');

    toastOptions.action?.onClick();
    expect(onSearchOtherStores).toHaveBeenCalledOnce();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('tells the user plainly when research found nothing', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { offers: [] } }),
    });
    render(<FindStoreButton itemId="item-1" />);

    fireEvent.click(screen.getByRole('button', { name: /Research prices/i }));

    await waitFor(() => expect(infoMock).toHaveBeenCalled());
    expect(successMock).not.toHaveBeenCalled();
    expect(errorMock).not.toHaveBeenCalled();
  });

  it('reports a network failure instead of silently doing nothing', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<FindStoreButton itemId="item-1" />);

    fireEvent.click(screen.getByRole('button', { name: /Research prices/i }));

    await waitFor(() => expect(errorMock).toHaveBeenCalled());
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
