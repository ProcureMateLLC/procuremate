import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RoomQrBatch, type BatchRoom } from '@/components/locations/room-qr-batch';

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

const ROOMS: BatchRoom[] = [
  { id: 'r-1', name: 'Supply Room', buildingName: 'Main Building' },
  { id: 'r-2', name: 'Break Room', buildingName: 'Main Building' },
  { id: 'r-3', name: 'Med Room', buildingName: 'Annex' },
];

const qrOk = (id: string, enabled = true) => ({
  ok: true,
  json: () =>
    Promise.resolve({ ok: true, data: { url: `https://procuremateai.com/r/${id}`, enabled } }),
});
const qrFail = (message: string) => ({
  ok: false,
  json: () => Promise.resolve({ ok: false, error: { message } }),
});

/** Which room a POST was for, read back off the URL (/api/rooms/<id>/qr). */
const roomOf = (call: unknown[]): string => String(call[0]).split('/')[3] ?? '';

describe('<RoomQrBatch> — print every room at once', () => {
  it('generates one label per room', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(qrOk(roomOf([url]))));
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('Supply Room')).toBeTruthy());
    expect(screen.getByText('Break Room')).toBeTruthy();
    expect(screen.getByText('Med Room')).toBeTruthy();
    expect(screen.getByRole('button', { name: /print 3 labels/i })).toBeTruthy();
  });

  it('asks each room for its own permanent code', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(qrOk(roomOf([url]))));
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(3));
    expect(fetchMock.mock.calls.map(roomOf).sort()).toEqual(['r-1', 'r-2', 'r-3']);
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as RequestInit).method).toBe('POST');
    }
  });

  // The point of the whole component: one bad room must not cost you the rest,
  // and it must not vanish either — a label quietly missing from a stack of
  // twenty is a room nobody realises is untracked.
  it('one room failing still prints the others, and names the one that failed', async () => {
    fetchMock.mockImplementation((url: string) => {
      const id = roomOf([url]);
      return id === 'r-2'
        ? Promise.resolve(qrFail('Could not generate a code.'))
        : Promise.resolve(qrOk(id));
    });
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toContain('Break Room');
    // The other two still printed.
    expect(screen.getByText('Supply Room')).toBeTruthy();
    expect(screen.getByText('Med Room')).toBeTruthy();
    expect(screen.getByRole('button', { name: /print 2 labels/i })).toBeTruthy();
  });

  it('survives a rejected request, not just an error response', async () => {
    fetchMock.mockImplementation((url: string) => {
      const id = roomOf([url]);
      return id === 'r-3' ? Promise.reject(new Error('network down')) : Promise.resolve(qrOk(id));
    });
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('alert').textContent).toContain('Med Room');
    expect(screen.getByRole('button', { name: /print 2 labels/i })).toBeTruthy();
  });

  // Paper that scans to a dead end is worse than no paper.
  it('skips disabled codes and says which', async () => {
    fetchMock.mockImplementation((url: string) => {
      const id = roomOf([url]);
      return Promise.resolve(qrOk(id, id !== 'r-2'));
    });
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(/disabled/i)).toBeTruthy());
    expect(screen.getByText(/Break Room/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /print 2 labels/i })).toBeTruthy();
  });

  it('cannot print until there is something to print', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    expect(screen.getByRole('button', { name: /^print$/i })).toHaveProperty('disabled', true);
  });

  it('says so plainly when every room failed rather than offering an empty print', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(qrFail('Nope.')));
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(/nothing to print/i)).toBeTruthy());
    expect(screen.getByRole('button', { name: /^print$/i })).toHaveProperty('disabled', true);
  });

  it('prints when asked', async () => {
    const print = vi.fn();
    window.print = print;
    fetchMock.mockImplementation((url: string) => Promise.resolve(qrOk(roomOf([url]))));
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /print 3 labels/i })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole('button', { name: /print 3 labels/i }));

    expect(print).toHaveBeenCalledTimes(1);
  });

  it('bounds each request so one unreachable room cannot hang the sheet', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(qrOk(roomOf([url]))));
    render(<RoomQrBatch rooms={ROOMS} onClose={vi.fn()} />);

    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(3));
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as RequestInit).signal).toBeTruthy();
    }
  });
});
