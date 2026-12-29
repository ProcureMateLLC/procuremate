import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SoftRemoveDialog } from '../soft-remove-dialog';

const pushMock = vi.fn();
let pathname = '/inventory';
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(search),
  usePathname: () => pathname,
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  pushMock.mockReset();
  pathname = '/inventory';
  search = '';
  globalThis.fetch = fetchMock as never;
});

describe('<SoftRemoveDialog>', () => {
  it('keeps the current room, filters and scroll after removal', async () => {
    pathname = '/locations/room-1';
    search = 'q=gloves&filter=low';
    fetchMock.mockResolvedValueOnce({ ok: true });
    render(
      <SoftRemoveDialog
        itemIds={['a-1']}
        itemName="Gloves"
        cascadedRecsCount={0}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    const [href, options] = pushMock.mock.calls[0]! as [string, { scroll: boolean }];
    const target = new URL(`http://x${href}`);
    expect(target.pathname).toBe('/locations/room-1');
    expect(target.searchParams.get('q')).toBe('gloves');
    expect(target.searchParams.get('filter')).toBe('low');
    expect(target.searchParams.get('undo')).toBe('a-1');
    expect(options).toEqual({ scroll: false });
  });

  it('fires the DELETE immediately on Remove (no deferred commit) and omits an empty reason', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true });
    render(
      <SoftRemoveDialog
        itemIds={['a-1']}
        itemName="Cookies"
        cascadedRecsCount={0}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('/api/inventory/a-1');
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body)).toEqual({});
  });

  it('sends the trimmed reason when one is typed', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true });
    render(
      <SoftRemoveDialog
        itemIds={['a-1']}
        itemName="Cookies"
        cascadedRecsCount={0}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText(/switched brands/i), {
      target: { value: '  switched brands  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(JSON.parse(init.body)).toEqual({ reason: 'switched brands' });
  });

  it('navigates to the undo toast preserving the current list filters', async () => {
    search = 'tab=low&q=cook';
    fetchMock.mockResolvedValueOnce({ ok: true });
    const onClose = vi.fn();
    render(
      <SoftRemoveDialog
        itemIds={['a-1']}
        itemName="Cookies"
        cascadedRecsCount={2}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());

    const target = new URL(`http://x${pushMock.mock.calls[0]![0] as string}`);
    expect(target.pathname).toBe('/inventory');
    expect(target.searchParams.get('tab')).toBe('low');
    expect(target.searchParams.get('q')).toBe('cook');
    expect(target.searchParams.get('undo')).toBe('a-1');
    expect(target.searchParams.get('undoName')).toBe('Cookies');
    expect(target.searchParams.get('cascaded')).toBe('2');
    expect(onClose).toHaveBeenCalled();
  });

  it('does not carry another page’s params when opened outside /inventory', async () => {
    pathname = '/inventory/a-1';
    search = 'from=detail';
    fetchMock.mockResolvedValueOnce({ ok: true });
    render(
      <SoftRemoveDialog
        itemIds={['a-1']}
        itemName="Cookies"
        cascadedRecsCount={0}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    const target = new URL(`http://x${pushMock.mock.calls[0]![0] as string}`);
    expect(target.pathname).toBe('/inventory');
    expect(target.searchParams.get('from')).toBeNull();
    expect(target.searchParams.get('undo')).toBe('a-1');
  });

  it('removes every stock row of a multi-room item and encodes them all in the undo param', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    render(
      <SoftRemoveDialog
        itemIds={['a-1', 'b-2', 'c-3']}
        itemName="Cookies"
        cascadedRecsCount={0}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const target = new URL(`http://x${pushMock.mock.calls[0]![0] as string}`);
    expect(target.searchParams.get('undo')).toBe('a-1,b-2,c-3');
  });

  it('surfaces a partial failure and retries only the rows still standing', async () => {
    // First attempt: b-2 fails; retry: succeeds.
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({ ok: !(url === '/api/inventory/b-2' && fetchMock.mock.calls.length <= 3) }),
    );
    render(
      <SoftRemoveDialog
        itemIds={['a-1', 'b-2', 'c-3']}
        itemName="Cookies"
        cascadedRecsCount={0}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.getByText(/removed 2 of 3 locations/i)).toBeTruthy());
    expect(pushMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());
    // The retry only re-issued the failed row's DELETE.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3]![0]).toBe('/api/inventory/b-2');
    // All three rows end up in the undo set.
    const target = new URL(`http://x${pushMock.mock.calls[0]![0] as string}`);
    expect(target.searchParams.get('undo')?.split(',').sort()).toEqual(['a-1', 'b-2', 'c-3']);
  });

  it('shows an error and stays open when the DELETE fails', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false });
    render(
      <SoftRemoveDialog
        itemIds={['a-1']}
        itemName="Cookies"
        cascadedRecsCount={0}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.getByText(/couldn.t remove/i)).toBeTruthy());
    expect(pushMock).not.toHaveBeenCalled();
  });
});
