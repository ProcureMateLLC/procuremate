import type { MobileRoomQr, MobileRoomQrUpdate } from '@procuremate/shared-types';
import { z } from 'zod';

import { apiRequest } from './client';
import type { MobileReadOptions } from './read-options';

export const mobileRoomQrSchema: z.ZodType<MobileRoomQr> = z
  .object({
    roomId: z.uuid(),
    roomName: z.string().min(1),
    url: z.url().nullable(),
    enabled: z.boolean(),
    imageUri: z
      .string()
      .max(100_000)
      .regex(/^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/)
      .nullable(),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .refine((value) => (value.url === null) === (value.imageUri === null));

const updateSchema: z.ZodType<MobileRoomQrUpdate> = z
  .object({
    action: z.enum(['regenerate', 'disable', 'enable']),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export function loadRoomQr(
  roomId: string,
  { client, signal }: MobileReadOptions = {},
): Promise<MobileRoomQr> {
  const path = roomQrPath(roomId);
  return client
    ? client.get(path, mobileRoomQrSchema, { signal })
    : apiRequest(path, mobileRoomQrSchema, { signal });
}

export function createRoomQr(roomId: string): Promise<MobileRoomQr> {
  return apiRequest(roomQrPath(roomId), mobileRoomQrSchema, { method: 'POST', body: {} });
}

export function updateRoomQr(roomId: string, command: MobileRoomQrUpdate): Promise<MobileRoomQr> {
  return apiRequest(roomQrPath(roomId), mobileRoomQrSchema, {
    method: 'PATCH',
    body: updateSchema.parse(command),
  });
}

function roomQrPath(roomId: string): string {
  return `/api/mobile/rooms/${z.uuid().parse(roomId)}/qr`;
}
