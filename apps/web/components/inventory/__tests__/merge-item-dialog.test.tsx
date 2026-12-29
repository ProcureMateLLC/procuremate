import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MergeItemDialog } from '../merge-item-dialog';

const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: refreshMock }),
}));
const successMock = vi.fn();
const errorMock = vi.fn();
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: successMock, error: errorMock }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  refreshMock.mockReset();
  successMock.mockReset();
  errorMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

const okJson = (data: unknown) => ({ ok: true, json: () => Promise.resolve({ ok: true, data }) });

/** Route GET /duplicate-check to `candidates` and POST /merge to `mergeResult`. */
function withRoutes(
  candidates: { itemId: string; displayName: string; roomName: string | null; score: number }[],
  mergeResult: { ok: boolean; data?: unknown; error?: { message: string } } | 'pending' = {
    ok: true,
    data: {},
  },
) {
  fetchMock.mockImplementation((url: string) => {
    if (url.includes('/api/inventory/duplicate-check')) {
      return Promise.resolve(okJson({ candidates }));
    }
    if (url === '/api/inventory/merge') {
      if (mergeResult === 'pending') return new Promise(() => undefined);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(mergeResult) });
    }
    return Promise.resolve(okJson({}));
  });
}

function searchFails() {
  fetchMock.mockImplementation((url: string) => {
    if (url.includes('/api/inventory/duplicate-check')) {
      return Promise.reject(new Error('network down'));
    }
    return Promise.resolve(okJson({}));
  });
}

function renderDialog(over: Partial<Parameters<typeof MergeItemDialog>[0]> = {}) {
  const onClose = vi.fn();
  const utils = render(
    <MergeItemDialog
      itemId="item-1"
      itemName="Widget A"
      excludeIds={['item-1']}
      onClose={onClose}
      {...over}
    />,
  );
  return { onClose, ...utils };
}

describe('<MergeItemDialog>', () => {
  it('fetches candidates from duplicate-check with includeExact=1 and renders them', async () => {
    withRoutes([{ itemId: 'item-2', displayName: 'Widget B', roomName: 'Pantry', score: 0.9 }]);
    renderDialog();

    await waitFor(() => expect(screen.getByText('Widget B')).toBeTruthy());
    const [url] = fetchMock.mock.calls.find((c) => String(c[0]).includes('duplicate-check')) as [
      string,
    ];
    expect(url).toContain('includeExact=1');
    expect(url).toContain(encodeURIComponent('Widget A'));
  });

  it('filters out ids in excludeIds', async () => {
    withRoutes([
      { itemId: 'item-2', displayName: 'Widget B', roomName: 'Pantry', score: 0.9 },
      { itemId: 'item-3', displayName: 'Widget C', roomName: 'Pantry', score: 0.8 },
    ]);
    renderDialog({ excludeIds: ['item-1', 'item-3'] });

    await waitFor(() => expect(screen.getByText('Widget B')).toBeTruthy());
    expect(screen.queryByText('Widget C')).toBeNull();
  });

  it('arms the confirm button once a target is picked', async () => {
    withRoutes([{ itemId: 'item-2', displayName: 'Widget B', roomName: 'Pantry', score: 0.9 }]);
    renderDialog();

    await waitFor(() => expect(screen.getByRole('option', { name: /Widget B/ })).toBeTruthy());
    const confirmButton = screen.getByRole('button', { name: 'Merge' });
    expect(confirmButton.hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('option', { name: /Widget B/ }));

    const armed = screen.getByRole('button', { name: /Merge into Widget B/ });
    expect(armed.hasAttribute('disabled')).toBe(false);
  });

  it('POSTs {loserItemId, survivorItemId} and shows the success toast with the new total', async () => {
    withRoutes([{ itemId: 'item-2', displayName: 'Widget B', roomName: 'Pantry', score: 0.9 }], {
      ok: true,
      data: { rows_combined: 2, rows_repointed: 1, survivor_total_quantity: 12 },
    });
    const { onClose } = renderDialog();

    await waitFor(() => expect(screen.getByRole('option', { name: /Widget B/ })).toBeTruthy());
    fireEvent.click(screen.getByRole('option', { name: /Widget B/ }));
    fireEvent.click(screen.getByRole('button', { name: /Merge into Widget B/ }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => c[0] === '/api/inventory/merge')).toBe(true),
    );
    const mergeCall = fetchMock.mock.calls.find((c) => c[0] === '/api/inventory/merge')!;
    const init = mergeCall[1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      loserItemId: 'item-1',
      survivorItemId: 'item-2',
    });

    await waitFor(() => expect(successMock).toHaveBeenCalled());
    expect(successMock).toHaveBeenCalledWith(expect.stringContaining('now 12 on hand'));
    expect(refreshMock).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the server error message on failure, keeps the dialog open, and re-enables the button', async () => {
    withRoutes([{ itemId: 'item-2', displayName: 'Widget B', roomName: 'Pantry', score: 0.9 }], {
      ok: false,
      error: { message: 'Server exploded' },
    });
    const { onClose } = renderDialog();

    await waitFor(() => expect(screen.getByRole('option', { name: /Widget B/ })).toBeTruthy());
    fireEvent.click(screen.getByRole('option', { name: /Widget B/ }));
    fireEvent.click(screen.getByRole('button', { name: /Merge into Widget B/ }));

    await waitFor(() => expect(errorMock).toHaveBeenCalledWith('Server exploded'));
    expect(onClose).not.toHaveBeenCalled();
    // Still open, and the confirm button is usable again (not stuck busy).
    const button = screen.getByRole('button', { name: /Merge into Widget B/ });
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('shows the distinct "Search failed" copy when the candidate search request fails', async () => {
    searchFails();
    renderDialog();

    await waitFor(() => expect(screen.getByText(/search failed/i)).toBeTruthy());
  });

  it('does not close on a backdrop click while a merge is in flight', async () => {
    withRoutes(
      [{ itemId: 'item-2', displayName: 'Widget B', roomName: 'Pantry', score: 0.9 }],
      'pending',
    );
    const { onClose, container } = renderDialog();

    await waitFor(() => expect(screen.getByRole('option', { name: /Widget B/ })).toBeTruthy());
    fireEvent.click(screen.getByRole('option', { name: /Widget B/ }));
    fireEvent.click(screen.getByRole('button', { name: /Merge into Widget B/ }));

    await waitFor(() => expect(screen.getByText(/Merging/)).toBeTruthy());
    fireEvent.click(container.firstChild as HTMLElement);
    expect(onClose).not.toHaveBeenCalled();
  });
});
