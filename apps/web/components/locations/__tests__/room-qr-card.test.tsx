import type { PropsWithChildren } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RoomQrCard } from '../room-qr-card';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/components/ui/toast', () => ({ useToast: () => toast }));
vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: PropsWithChildren) => children,
}));
vi.mock('@/components/brand/logo', () => ({ Logo: () => null }));

const fetchMock = vi.fn<typeof fetch>();
const revision = 'a'.repeat(64);
const updatedRevision = 'b'.repeat(64);
const url = 'https://www.procuremateai.com/r/old-code';
function response(data = { url, enabled: true, revision }) {
  return Promise.resolve(new Response(JSON.stringify({ ok: true, data }), { status: 200 }));
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset().mockImplementation(() => response());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('requires confirmation before replacing a printed code and sends its observed revision', async () => {
  render(<RoomQrCard roomId="room-1" roomName="Supply" open onClose={vi.fn()} />);
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Regenerate' })).not.toBeDisabled(),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
  expect(screen.getByRole('alert')).toHaveTextContent('The printed code stops working');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Keep current code' }));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
  fetchMock.mockImplementationOnce(() =>
    response({
      url: 'https://www.procuremateai.com/r/new-code',
      enabled: true,
      revision: updatedRevision,
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Replace code' }));
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  expect(fetchMock).toHaveBeenLastCalledWith('/api/rooms/room-1/qr', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'regenerate', expectedRevision: revision }),
  });
});

it('refreshes a conflicted code before another action and preserves the disabled state', async () => {
  render(<RoomQrCard roomId="room-1" roomName="Supply" open onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Disable' })).not.toBeDisabled());
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ ok: false, error: { message: 'Code changed' } }), {
      status: 409,
    }),
  );
  fetchMock.mockImplementationOnce(() =>
    response({ url, enabled: false, revision: updatedRevision }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Disable' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Enable' })).not.toBeDisabled());
  expect(fetchMock).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
  expect(fetchMock.mock.calls[3]?.[1]?.body).toBe(
    JSON.stringify({ action: 'enable', expectedRevision: updatedRevision }),
  );
});

it('offers retry when the initial code fails to load', async () => {
  fetchMock.mockRejectedValueOnce(new Error('offline'));
  render(<RoomQrCard roomId="room-1" roomName="Supply" open onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Print' })).not.toBeDisabled());
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
