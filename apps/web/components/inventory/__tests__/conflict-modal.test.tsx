import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ConflictModal } from '../conflict-modal';

const replaceMock = vi.fn();
const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock, refresh: refreshMock }),
  useSearchParams: () => new URLSearchParams('conflict=item-1'),
  usePathname: () => '/inventory',
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  replaceMock.mockReset();
  refreshMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

describe('<ConflictModal>', () => {
  it('renders both conflict values from /api/inventory/conflicts/[id]', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            id: 'c1',
            value_a: { source: 'chat', count: 10 },
            value_b: { source: 'vision', count: 7 },
          },
        }),
    });
    render(<ConflictModal itemId="item-1" />);
    await waitFor(() => expect(screen.getByText('10', { exact: false })).toBeTruthy());
    expect(screen.getByText(/chat/i)).toBeTruthy();
    expect(screen.getByText(/vision/i)).toBeTruthy();
  });

  it('posts { chosen: "b" } when user picks B and resolves', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            id: 'c1',
            value_a: { source: 'chat', count: 10 },
            value_b: { source: 'vision', count: 7 },
          },
        }),
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { resolved: true } }),
    });

    render(<ConflictModal itemId="item-1" />);
    await waitFor(() => screen.getByLabelText(/vision/i));
    fireEvent.click(screen.getByLabelText(/vision/i));
    fireEvent.click(screen.getByRole('button', { name: /resolve/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [, post] = fetchMock.mock.calls[1] as [string, { method: string; body: string }];
    expect(post.method).toBe('POST');
    expect(JSON.parse(post.body)).toEqual({ chosen: 'b' });
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
  });

  it('shows "already resolved" UI when GET returns 404', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: () => Promise.resolve({ error: 'No open conflict', code: 'no_open_conflict' }),
    });
    render(<ConflictModal itemId="item-1" />);
    await waitFor(() => expect(screen.getByText(/already resolved/i)).toBeTruthy());
  });
});
