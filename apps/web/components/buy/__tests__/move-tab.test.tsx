import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MoveTab } from '../move-tab';
import type { RebalanceLine } from '@/lib/buy/reorder-board';

const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: refreshMock }),
}));

const successToast = vi.fn();
const errorToast = vi.fn();
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: successToast, error: errorToast }),
}));

const captureException = vi.fn();
vi.mock('@sentry/nextjs', () => ({ captureException: (e: unknown) => captureException(e) }));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  refreshMock.mockReset();
  successToast.mockReset();
  errorToast.mockReset();
  captureException.mockReset();
  globalThis.fetch = fetchMock as never;
});

function line(overrides: Partial<RebalanceLine> = {}): RebalanceLine {
  return {
    productKey: 'p-1',
    productName: 'Adult Diapers',
    buildingId: 'b-1',
    buildingName: 'Main building',
    moves: [
      {
        fromRoomId: 'r-storage',
        fromRoomName: 'Storage',
        fromItemId: 'item-9',
        toRoomId: 'r-break',
        toRoomName: 'Break Room',
        quantity: 4,
      },
    ],
    rooms: [],
    ...overrides,
  };
}

describe('<MoveTab>', () => {
  it('renders the suggested move from the engine rebalances', () => {
    render(<MoveTab lines={[line()]} />);
    expect(screen.getByText('Adult Diapers')).toBeInTheDocument();
    // Total units to move is summed across the line's moves.
    expect(screen.getByText('Move 4')).toBeInTheDocument();
    expect(screen.getByText(/Main building · Storage/)).toBeInTheDocument();
    expect(screen.getByText(/Main building · Break Room/)).toBeInTheDocument();
  });

  it('executes the transfer against the giving room record', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true }) });
    render(<MoveTab lines={[line()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    // Must post to the SOURCE item — posting to the destination would move stock
    // the wrong way.
    expect(url).toBe('/api/inventory/item-9/transfer');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ to_location_id: 'r-break', quantity: 4 });
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
  });

  it('surfaces a failed move instead of silently marking it done', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { message: 'Not enough stock' } }),
    });
    render(<MoveTab lines={[line()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));

    await waitFor(() => expect(errorToast).toHaveBeenCalledWith('Not enough stock'));
    expect(successToast).not.toHaveBeenCalled();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('blames the connection without paging Sentry when the request never lands', async () => {
    // Safari phrases a dropped connection as "TypeError: Load failed"; it is
    // unactionable noise, so the user is told to retry and nothing reports
    // (PM-455).
    fetchMock.mockRejectedValueOnce(new TypeError('Load failed'));
    render(<MoveTab lines={[line()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));

    await waitFor(() =>
      expect(errorToast).toHaveBeenCalledWith('Move failed — check your connection'),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it('reports a failure that is NOT the connection', async () => {
    // The other half of the split: the server answered, so a throw after that
    // is an app bug and must still reach Sentry — with copy that does not
    // blame the user's network for it.
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true }) });
    refreshMock.mockImplementationOnce(() => {
      throw new Error('refresh exploded');
    });
    render(<MoveTab lines={[line()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));

    await waitFor(() => expect(captureException).toHaveBeenCalledTimes(1));
    expect(errorToast).toHaveBeenCalledWith('Move failed — please try again');
  });

  it('disables the action when the source record is unknown', () => {
    const l = line();
    const [move] = l.moves;
    render(<MoveTab lines={[{ ...l, moves: [{ ...move!, fromItemId: undefined }] }]} />);
    expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled();
  });

  it('explains the empty state rather than showing a blank tab', () => {
    render(<MoveTab lines={[]} />);
    expect(screen.getByText(/nothing to move right now/i)).toBeInTheDocument();
  });
});
