import type { MobileRoomQr } from '@procuremate/shared-types';
import { apiRequest } from '../client';
import { createRoomQr, loadRoomQr, mobileRoomQrSchema, updateRoomQr } from '../room-qr';

jest.mock('../client', () => ({ apiRequest: jest.fn() }));
const requestMock = jest.mocked(apiRequest);
const roomId = '44444444-4444-4444-8444-444444444444';
const qr: MobileRoomQr = {
  roomId,
  roomName: 'Supply',
  url: `https://www.procuremateai.com/r/${'a'.repeat(32)}`,
  enabled: true,
  imageUri: 'data:image/svg+xml;base64,PHN2Zy8+',
  revision: 'a'.repeat(64),
};
beforeEach(() => {
  requestMock.mockReset().mockResolvedValue(qr);
});

it('reads, explicitly creates, and updates with the observed revision', async () => {
  const signal = new AbortController().signal;
  await loadRoomQr(roomId, { signal });
  expect(requestMock).toHaveBeenLastCalledWith(
    `/api/mobile/rooms/${roomId}/qr`,
    mobileRoomQrSchema,
    { signal },
  );
  await createRoomQr(roomId);
  expect(requestMock).toHaveBeenLastCalledWith(
    `/api/mobile/rooms/${roomId}/qr`,
    mobileRoomQrSchema,
    { method: 'POST', body: {} },
  );
  const command = { action: 'disable' as const, expectedRevision: qr.revision };
  await updateRoomQr(roomId, command);
  expect(requestMock).toHaveBeenLastCalledWith(
    `/api/mobile/rooms/${roomId}/qr`,
    mobileRoomQrSchema,
    { method: 'PATCH', body: command },
  );
});

it('does not send malformed room ids or revisions', () => {
  expect(() => createRoomQr('other/room')).toThrow();
  expect(() => updateRoomQr(roomId, { action: 'regenerate', expectedRevision: '' })).toThrow();
  expect(requestMock).not.toHaveBeenCalled();
});

it('accepts a not-yet-created QR and rejects mismatched image/link states', () => {
  expect(mobileRoomQrSchema.parse(qr)).toEqual(qr);
  expect(mobileRoomQrSchema.safeParse({ ...qr, url: null, imageUri: null }).success).toBe(true);
  expect(mobileRoomQrSchema.safeParse({ ...qr, imageUri: null }).success).toBe(false);
  expect(mobileRoomQrSchema.safeParse({ ...qr, secret: 'unexpected' }).success).toBe(false);
});

it('rejects image formats the native Base64 data loader cannot render', () => {
  for (const imageUri of [
    '<svg/>',
    'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E',
    'data:image/svg+xml;base64,%3Csvg%2F%3E',
    'data:image/svg+xml;base64,',
    'https://example.com/code.svg',
  ]) {
    expect(mobileRoomQrSchema.safeParse({ ...qr, imageUri }).success).toBe(false);
  }
});
