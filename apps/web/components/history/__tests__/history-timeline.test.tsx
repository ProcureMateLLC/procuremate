import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { HistoryTimeline, type TimelineRow } from '../history-timeline';

const refresh = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: toastSuccess, error: toastError, warning: vi.fn(), info: vi.fn() }),
}));

// jsdom has no scrollIntoView; the rail's focus behavior calls it.
beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined;
});

beforeEach(() => {
  vi.clearAllMocks();
});

function changeRow(overrides: Partial<TimelineRow> = {}): TimelineRow {
  return {
    id: 'c-1',
    kind: 'change',
    name: 'Endo File',
    when: '2026-08-24T14:05:00.000Z',
    itemId: 'item-1',
    delta: -2,
    before: 10,
    after: 8,
    source: 'manual',
    sourceLabel: 'Manual adjustment',
    roomId: 'room-1',
    roomName: 'Supply Closet',
    actorId: null,
    actorName: null,
    snapshot: null,
    ...overrides,
  };
}

describe('<HistoryTimeline>', () => {
  it('opens the event detail dialog from a list row click', () => {
    render(<HistoryTimeline rows={[changeRow()]} />);
    fireEvent.click(screen.getByRole('button', { name: 'View details for Endo File' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Endo File')).toBeInTheDocument();
    expect(within(dialog).getByText('10 → 8')).toBeInTheDocument();
    expect(within(dialog).getByText('Supply Closet')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Open item' })).toHaveAttribute(
      'href',
      '/inventory/item-1',
    );
    expect(within(dialog).getByRole('link', { name: 'Open room' })).toHaveAttribute(
      'href',
      '/locations/room-1',
    );
  });

  it('opens the same detail from a rail node click', () => {
    render(<HistoryTimeline rows={[changeRow()]} />);
    // The rail node's accessible name is "<name> · <time>".
    fireEvent.click(screen.getByRole('listitem', { name: /Endo File ·/ }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows the captured snapshot for a camera-driven change', () => {
    render(
      <HistoryTimeline
        rows={[
          changeRow({
            source: 'camera',
            sourceLabel: 'Camera',
            snapshot: {
              kind: 'inference',
              resultId: 'inf-1',
              initialUrl: 'https://example.test/signed.jpg',
              hasDurablePath: true,
            },
          }),
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View details for Endo File' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('What the camera saw')).toBeInTheDocument();
    expect(
      within(dialog).getByAltText('Camera evidence for this inventory change'),
    ).toHaveAttribute('src', 'https://example.test/signed.jpg');
  });

  it('is honest when a camera event stored no image', () => {
    render(
      <HistoryTimeline
        rows={[changeRow({ source: 'camera', sourceLabel: 'Camera', snapshot: null })]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View details for Endo File' }));

    expect(screen.getByText('No image was stored for this event.')).toBeInTheDocument();
  });

  it('names the source once on an actor-less row, not twice (PM-434)', () => {
    render(<HistoryTimeline rows={[changeRow()]} />);
    // Only the source pill carries "Manual adjustment"; the old actor fallback
    // repeated it as plain text right next to the pill. Scoped to the list row
    // (the rail card above renders its own copy of the label).
    const row = document.getElementById('hx-row-c-1');
    expect(row).not.toBeNull();
    expect(within(row!).getAllByText('Manual adjustment')).toHaveLength(1);
  });

  it('keeps inner links working without opening the dialog', () => {
    render(<HistoryTimeline rows={[changeRow()]} />);
    fireEvent.click(screen.getByRole('link', { name: 'Endo File' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the row a container so its links stay reachable to assistive tech', () => {
    // A `role="button"` row would make its own children presentational, hiding
    // the item/room/actor links and the whole delta reading from a screen
    // reader. The Details button is the affordance instead.
    render(<HistoryTimeline rows={[changeRow()]} />);
    const row = document.getElementById('hx-row-c-1')!;
    expect(row).not.toHaveAttribute('role', 'button');
    expect(within(row).getByRole('link', { name: 'Endo File' })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: /View details/ })).toBeInTheDocument();
  });
});

describe('undo from the event detail dialog (PM-451)', () => {
  it('offers Undo on a camera entry and reverses every raw change behind it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { correction_change_id: 'corr-1' } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <HistoryTimeline
        rows={[
          changeRow({
            source: 'camera',
            sourceLabel: 'Camera',
            actorName: null,
            count: 2,
            undoIds: ['raw-1', 'raw-2'],
          }),
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View details for Endo File' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo this change' }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(fetchMock.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      '/api/inventory/changes/raw-1/undo',
      '/api/inventory/changes/raw-2/undo',
    ]);
    expect(refresh).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('reports the honest partial state when a later undo in a burst fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { correction_change_id: 'corr-1' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        json: () => Promise.resolve({ ok: false, error: { message: 'Change already undone' } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <HistoryTimeline
        rows={[changeRow({ source: 'camera', sourceLabel: 'Camera', undoIds: ['raw-1', 'raw-2'] })]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View details for Endo File' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo this change' }));

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError.mock.calls[0]![0]).toMatch(/Undid 1 of 2/);
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('never offers Undo on a reversed entry — it shows the Undone badge instead', () => {
    render(
      <HistoryTimeline
        rows={[changeRow({ source: 'camera', sourceLabel: 'Camera', undone: true, undoIds: null })]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View details for Endo File' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: 'Undo this change' })).toBeNull();
    expect(within(dialog).getByText('Undone')).toBeInTheDocument();
  });

  it('labels a correction as the undo of an earlier entry and hides machine notes', () => {
    render(
      <HistoryTimeline
        rows={[
          changeRow({
            source: 'correction',
            sourceLabel: 'Correction',
            delta: 2,
            before: 8,
            after: 10,
            undoOfChangeId: 'cam-1',
            note: '{"kind":"undo_correction","undo_of_change_id":"cam-1"}',
          }),
        ]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'View details for Endo File' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Undo of an earlier entry')).toBeInTheDocument();
    expect(within(dialog).queryByText(/undo_correction/)).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Undo this change' })).toBeNull();
  });
});
