import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NeedsReviewModal } from '../needs-review-modal';

const replaceMock = vi.fn();
const refreshMock = vi.fn();
let currentSearch = new URLSearchParams('review=item-1');
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock, refresh: refreshMock }),
  useSearchParams: () => currentSearch,
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  replaceMock.mockReset();
  refreshMock.mockReset();
  currentSearch = new URLSearchParams('review=item-1');
  globalThis.fetch = fetchMock as never;
});

describe('<NeedsReviewModal>', () => {
  function renderModal(detectionIndex?: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <NeedsReviewModal itemId="item-1" detectionIndex={detectionIndex} />
      </QueryClientProvider>,
    );
  }

  it('renders qty and confidence and posts approve with user_confirmed:true', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            detection: {
              cameraEventId: 'e1',
              inventoryItemId: 'item-1',
              quantity: 45,
              confidence: 0.62,
              triggeredAt: '2026-05-22T10:00:00Z',
              snapshotUrl: null,
              detectionIndex: 0,
            },
            total: 1,
            index: 0,
          },
        }),
    });
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ data: {} }) });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 });

    renderModal();
    // Exact match, NOT /45/: the "Triggered N hours ago" line derives its hour
    // count from real Date.now() against the fixed triggeredAt, so it drifts daily
    // and intermittently contains "45" (e.g. "1453 hours ago"). A loose /45/
    // substring then matches two elements and throws — a time-dependent flake.
    await waitFor(() => expect(screen.getByText('45')).toBeTruthy());
    expect(screen.getByText(/62%/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /approve/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const [url, init] = fetchMock.mock.calls[1] as [string, { method: string; body: string }];
    expect(url).toBe('/api/camera-events/e1/review');
    const body = JSON.parse(init.body) as {
      detections: { user_confirmed: boolean; quantity: number }[];
    };
    expect(body.detections[0]?.user_confirmed).toBe(true);
    expect(body.detections[0]?.quantity).toBe(45);
  });

  it('shows pager when total > 1', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            detection: {
              cameraEventId: 'e1',
              inventoryItemId: 'item-1',
              quantity: 5,
              confidence: 0.6,
              triggeredAt: 'x',
              snapshotUrl: null,
              detectionIndex: 0,
            },
            total: 3,
            index: 0,
          },
        }),
    });
    renderModal();
    await waitFor(() => expect(screen.getByText(/1 of 3/i)).toBeTruthy());
  });

  it('requests evidence from only the camera selected by the review queue', async () => {
    currentSearch = new URLSearchParams(
      'tab=needs_review&review=item-1&camera=11111111-1111-4111-8111-111111111111',
    );
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: {
            detection: {
              cameraEventId: 'e1',
              inventoryItemId: 'item-1',
              quantity: 5,
              confidence: 0.6,
              triggeredAt: 'x',
              snapshotUrl: null,
              detectionIndex: 0,
            },
            total: 1,
            index: 0,
          },
        }),
    });

    renderModal();

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/inventory/needs-review/item-1?index=0&camera=11111111-1111-4111-8111-111111111111',
        { cache: 'no-store' },
      ),
    );
  });

  it.each(['Approve', 'Reject'])(
    'reviews every remaining detection in order with %s and keeps the camera filter',
    async (action) => {
      currentSearch = new URLSearchParams('review=item-1&detectionIndex=0&camera=camera-1');
      const pending = ['e1', 'e2', 'e3'];
      const reviewed: string[] = [];
      let releaseRefresh: (() => void) | undefined;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const eventId = url.split('/')[3]!;
          reviewed.push(eventId);
          pending.splice(pending.indexOf(eventId), 1);
          return { ok: true };
        }
        expect(url).toBe('/api/inventory/needs-review/item-1?index=0&camera=camera-1');
        if (reviewed.length === 1) {
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
        }
        return detectionResponse(pending, 0);
      });

      renderModal('0');
      await screen.findByText('10');
      fireEvent.click(screen.getByRole('button', { name: action }));
      await waitFor(() => expect(releaseRefresh).toBeTypeOf('function'));
      expect(screen.queryByRole('button', { name: action })).toBeNull();
      expect(reviewed).toEqual(['e1']);

      releaseRefresh?.();
      await screen.findByText('20');
      fireEvent.click(screen.getByRole('button', { name: action }));
      await screen.findByText('30');
      fireEvent.click(screen.getByRole('button', { name: action }));

      await waitFor(() => expect(reviewed).toEqual(['e1', 'e2', 'e3']));
      await waitFor(() =>
        expect(replaceMock).toHaveBeenCalledWith('?camera=camera-1', { scroll: false }),
      );
    },
  );

  it('uses the clamped index and keeps the previous remaining row available after the last row', async () => {
    currentSearch = new URLSearchParams('review=item-1&detectionIndex=99&camera=camera-1');
    const pending = ['e1', 'e2', 'e3'];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        pending.splice(pending.indexOf(url.split('/')[3]!), 1);
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve(detectionResponse(pending, 99));
    });

    renderModal('99');
    await screen.findByText('3 of 3');
    expect(screen.getByRole('button', { name: '▸' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    await screen.findByText('2 of 2');
    expect(screen.getByText('20')).toBeTruthy();
    expect(replaceMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '◂' }));
    expect(replaceMock).toHaveBeenCalledWith('?review=item-1&detectionIndex=0&camera=camera-1', {
      scroll: false,
    });
  });

  it('cannot resubmit the reviewed row after a failed reload and can retry the remaining queue', async () => {
    let reviewed = false;
    let failing = true;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        reviewed = true;
        return Promise.resolve({ ok: true });
      }
      if (reviewed && failing) return Promise.resolve({ ok: false, status: 503 });
      return Promise.resolve(detectionResponse(reviewed ? ['e2'] : ['e1', 'e2'], 0));
    });

    renderModal();
    await screen.findByText('10');
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByText('Could not load detection', {}, { timeout: 2500 });
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByText('10')).toBeNull();

    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('20');
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });
});

function detectionResponse(pending: string[], requestedIndex: number) {
  if (pending.length === 0) return { ok: false, status: 404 };
  const index = Math.min(requestedIndex, pending.length - 1);
  const cameraEventId = pending[index]!;
  return {
    ok: true,
    json: () =>
      Promise.resolve({
        data: {
          detection: {
            cameraEventId,
            inventoryItemId: 'item-1',
            quantity: Number(cameraEventId.slice(1)) * 10,
            confidence: 0.6,
            triggeredAt: '2026-09-20T12:00:00Z',
            snapshotUrl: '/camera-snapshot.jpg',
            detectionIndex: 0,
          },
          total: pending.length,
          index,
        },
      }),
  };
}
