import { Buffer } from 'node:buffer';
import qrcode from 'qrcode-generator';
import type { MobileRoomQr } from '@procuremate/shared-types';
import { roomQrRevision, roomQrUrl, type RoomQrRecord } from '@/lib/room-qr/manage';

export function renderRoomQrSvg(url: string): string {
  const code = qrcode(0, 'M');
  code.addData(url);
  code.make();
  // Four clear modules around the code keep it scannable on either theme.
  return code.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
}

export function buildMobileRoomQr(room: RoomQrRecord, origin: string): MobileRoomQr {
  const url = room.qr_token === null ? null : roomQrUrl(origin, room.qr_token);
  return {
    roomId: room.id,
    roomName: room.name,
    url,
    enabled: room.qr_enabled,
    // Expo Image's Android data loader always Base64-decodes data: payloads.
    imageUri:
      url === null
        ? null
        : `data:image/svg+xml;base64,${Buffer.from(renderRoomQrSvg(url), 'utf8').toString('base64')}`,
    revision: roomQrRevision(room),
  };
}
