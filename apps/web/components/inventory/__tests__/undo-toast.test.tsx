import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { UndoToast } from '../undo-toast';

const replaceMock = vi.fn();
const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock, refresh: refreshMock }),
  useSearchParams: () => new URLSearchParams('undo=item-1&undoName=Gloves&cascaded=0'),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  replaceMock.mockReset();
  refreshMock.mockReset();
  vi.useFakeTimers();
  globalThis.fetch = fetchMock as never;
});

describe('<UndoToast>', () => {
  // The removal has already committed by the time this toast mounts — the toast
  // must never issue the DELETE itself (the old deferred-commit design silently
  // cancelled the removal on any unmount within 5s).
  it('never fetches on its own; it just dismisses after the undo window', async () => {
    render(<UndoToast itemIds={['item-1']} itemName="Gloves" cascadedRecsCount={0} />);
    expect(screen.getByText(/removed gloves/i)).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(20_000);
      await Promise.resolve();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    // Auto-dismiss clears the undo params from the URL.
    expect(replaceMock).toHaveBeenCalled();
    const cleared = replaceMock.mock.calls[0]![0] as string;
    expect(cleared).not.toContain('undo=');
  });

  it('survives unmount without losing the delete (nothing to abort)', async () => {
    const { unmount } = render(
      <UndoToast itemIds={['item-1']} itemName="Gloves" cascadedRecsCount={0} />,
    );
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    unmount();
    // No fetch, no error — the item stays deleted because the DELETE already ran.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Undo restores every removed stock row and clears the undo params', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    render(<UndoToast itemIds={['item-1', 'item-2']} itemName="Gloves" cascadedRecsCount={0} />);
    fireEvent.click(screen.getByRole('button', { name: /undo/i }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const urls = fetchMock.mock.calls.map((c) => c[0] as string).sort();
    expect(urls).toEqual(['/api/inventory/item-1/restore', '/api/inventory/item-2/restore']);
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as { method: string }).method).toBe('POST');
    }
    expect(screen.getByText(/restored gloves/i)).toBeTruthy();
    expect(refreshMock).toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(replaceMock).toHaveBeenCalled();
  });

  it('shows an error when the restore fails', async () => {
    fetchMock.mockResolvedValue({ ok: false });
    render(<UndoToast itemIds={['item-1']} itemName="Gloves" cascadedRecsCount={0} />);
    fireEvent.click(screen.getByRole('button', { name: /undo/i }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText(/couldn.t restore gloves/i)).toBeTruthy();
  });

  it('reports a partial restore honestly instead of advising a re-add', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve({ ok: url === '/api/inventory/item-1/restore' }),
    );
    render(<UndoToast itemIds={['item-1', 'item-2']} itemName="Gloves" cascadedRecsCount={0} />);
    fireEvent.click(screen.getByRole('button', { name: /undo/i }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText(/restored gloves in 1 of 2 locations/i)).toBeTruthy();
    expect(refreshMock).toHaveBeenCalled();
  });
});
