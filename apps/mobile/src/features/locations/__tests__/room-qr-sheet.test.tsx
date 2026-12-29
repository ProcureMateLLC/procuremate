import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileRoomQr,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Share } from 'react-native';

import { createRoomQr, loadRoomQr, updateRoomQr } from '../../../lib/api/room-qr';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { RoomQrSheet } from '../room-qr-sheet';

jest.mock('../../../lib/api/room-qr', () => ({
  ...jest.requireActual('../../../lib/api/room-qr'),
  loadRoomQr: jest.fn(),
  createRoomQr: jest.fn(),
  updateRoomQr: jest.fn(),
}));
const loadMock = jest.mocked(loadRoomQr);
const createMock = jest.mocked(createRoomQr);
const updateMock = jest.mocked(updateRoomQr);
const clients = new Set<QueryClient>();
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Maple Park', vertical: 'nursing_home' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: true,
    atomic_scan_commit: true,
    atomic_receiving: true,
    push_ios: false,
    request_actions: true,
    internal_transfer: true,
    web_handoff: true,
    invoice_approval: true,
    onboarding_capture: true,
    item_edit: true,
  },
  unreadNotifications: 0,
  serverTime: '2026-09-03T12:00:00Z',
} as const satisfies MobileBootstrap;
const qr: MobileRoomQr = {
  roomId: '44444444-4444-4444-8444-444444444444',
  roomName: 'Supply',
  url: `https://www.procuremateai.com/r/${'a'.repeat(32)}`,
  enabled: true,
  imageUri: 'data:image/svg+xml;base64,PHN2Zy8+',
  revision: 'a'.repeat(64),
};

beforeEach(() => {
  loadMock.mockReset().mockResolvedValue(qr);
  createMock.mockReset().mockResolvedValue(qr);
  updateMock.mockReset().mockResolvedValue({ ...qr, revision: 'b'.repeat(64) });
});
afterEach(async () => {
  await flushQueryNotificationActs();
  await Promise.all([...clients].map((client) => client.cancelQueries()));
  await cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  jest.restoreAllMocks();
});
async function renderSheet(role: 'staff' | 'manager' = 'manager') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  await render(
    <QueryClientProvider client={client}>
      <RoomQrSheet bootstrap={{ ...bootstrap, role }} roomId={qr.roomId} onClose={jest.fn()} />
    </QueryClientProvider>,
  );
  return client;
}

it('reads without creating a code and shares the existing room link', async () => {
  const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: Share.sharedAction });
  await renderSheet();
  expect((await screen.findByLabelText('QR code for Supply')).props.source).toEqual([
    { uri: qr.imageUri },
  ]);
  await fireEvent.press(screen.getByRole('button', { name: 'Share link' }));
  expect(share).toHaveBeenCalledWith({ title: 'Supply room code', message: qr.url });
  expect(createMock).not.toHaveBeenCalled();
  expect(updateMock).not.toHaveBeenCalled();
});

it('creates only after an explicit action, then displays the stored code', async () => {
  loadMock.mockResolvedValue({ ...qr, url: null, imageUri: null });
  await renderSheet();
  const create = await screen.findByRole('button', { name: 'Create room code' });
  expect(createMock).not.toHaveBeenCalled();
  await fireEvent.press(create);
  expect(await screen.findByLabelText('QR code for Supply')).toBeTruthy();
  expect(createMock).toHaveBeenCalledTimes(1);
  expect(createMock).toHaveBeenCalledWith(qr.roomId);
});

it('requires confirmation before invalidating printed codes and sends the observed revision', async () => {
  await renderSheet();
  await fireEvent.press(await screen.findByRole('button', { name: 'Regenerate code' }));
  expect(screen.getByText(/The printed code stops working/)).toBeTruthy();
  expect(updateMock).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Keep current code' }));
  expect(updateMock).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Regenerate code' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Replace code' }));
  await waitFor(() =>
    expect(updateMock).toHaveBeenCalledWith(qr.roomId, {
      action: 'regenerate',
      expectedRevision: qr.revision,
    }),
  );
  expect(await screen.findByText('New code is ready. Replace any printed copies.')).toBeTruthy();
});

it('uses explicit enable/disable actions and the latest revision for the next action', async () => {
  updateMock
    .mockResolvedValueOnce({ ...qr, enabled: false, revision: 'b'.repeat(64) })
    .mockResolvedValueOnce({ ...qr, revision: 'c'.repeat(64) });
  await renderSheet();
  await fireEvent.press(await screen.findByRole('button', { name: 'Disable code' }));
  const enable = await screen.findByRole('button', { name: 'Enable code' });
  expect(screen.getByRole('button', { name: 'Share link' })).toBeDisabled();
  await fireEvent.press(enable);
  await waitFor(() =>
    expect(updateMock).toHaveBeenLastCalledWith(qr.roomId, {
      action: 'enable',
      expectedRevision: 'b'.repeat(64),
    }),
  );
});

it('refreshes after a conflict without silently trying regeneration again', async () => {
  const latest = {
    ...qr,
    url: `https://www.procuremateai.com/r/${'b'.repeat(32)}`,
    revision: 'b'.repeat(64),
  };
  loadMock.mockResolvedValueOnce(qr).mockResolvedValue(latest);
  updateMock.mockRejectedValue({
    kind: 'conflict',
    status: 409,
    code: 'room_qr_changed',
    message: 'This room or its QR code changed. Refresh the code before trying again.',
  });
  await renderSheet();
  await fireEvent.press(await screen.findByRole('button', { name: 'Regenerate code' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Replace code' }));
  expect(await screen.findByText(latest.url!)).toBeTruthy();
  expect(updateMock).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Check the current code')).toBeTruthy();
});

it('offers a retry when reading fails and does not fabricate an uncreated code', async () => {
  loadMock
    .mockRejectedValueOnce({ kind: 'offline', status: 0, message: 'Connect to continue.' })
    .mockResolvedValue(qr);
  await renderSheet();
  expect(await screen.findByText('QR code could not load')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Create room code' })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByLabelText('QR code for Supply')).toBeTruthy();
});

it('never requests a code for staff', async () => {
  await renderSheet('staff');
  expect(loadMock).not.toHaveBeenCalled();
  expect(screen.queryByText('Room QR code')).toBeNull();
});
