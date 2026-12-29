import { z } from 'zod';

import { apiRequest } from './client';
import type { MobileReadOptions } from './read-options';

export const watchedAreaSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().min(0.05).max(1),
    height: z.number().min(0.05).max(1),
  })
  .strict()
  .refine(
    (box) =>
      box.x + box.width <= 1 &&
      box.y + box.height <= 1 &&
      !(box.width >= 0.95 && box.height >= 0.95),
  );
export type WatchedArea = z.infer<typeof watchedAreaSchema>;

export function isPrivateCameraAddress(address: string): boolean {
  const parts = address.split('.');
  if (
    parts.length !== 4 ||
    parts.some((part) => !/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255)
  )
    return false;
  const [a, b, , d] = parts.map(Number);
  return (
    d !== 0 &&
    d !== 255 &&
    (a === 10 || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168))
  );
}

const endpointSchema = z
  .object({
    address: z.string().refine(isPrivateCameraAddress),
    port: z.number().int().min(1024).max(65535),
    certificate_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const setupReceiptSchema = z
  .object({
    id: z.string().uuid(),
    agent_id: z.string().uuid(),
    state: z.enum(['armed', 'ready', 'authorized', 'prepared', 'committed', 'revoked', 'expired']),
    expires_at: z.string().datetime({ offset: true }),
    endpoint: endpointSchema.nullable(),
    prepared: z
      .object({
        camera_id: z.string().uuid(),
        room_id: z.string().uuid(),
        monitoring_box: watchedAreaSchema,
      })
      .strict()
      .nullable(),
    committed_camera_id: z.string().uuid().nullable(),
  })
  .strict();
export type SetupReceipt = z.infer<typeof setupReceiptSchema>;

export const setupOptionsSchema = z
  .object({
    runtimes: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            name: z.string(),
            state: z.enum(['ready', 'offline', 'update_required']),
          })
          .strict(),
      )
      .max(250),
    rooms: z.array(z.object({ id: z.string().uuid(), name: z.string() }).strict()).max(250),
  })
  .strict();

export const setupStartSchema = z
  .object({ session: setupReceiptSchema, assertion: z.string().min(32).max(4096) })
  .strict();
export type SetupStart = z.infer<typeof setupStartSchema>;
export type SetupRequest = Readonly<{ request_id: string; agent_id: string; nonce: string }>;
const sessionsPath = '/api/mobile/cameras/setup-sessions';

export function loadPhoneSetupOptions({ client, signal }: MobileReadOptions = {}) {
  return client
    ? client.get(sessionsPath, setupOptionsSchema, { signal })
    : apiRequest(sessionsPath, setupOptionsSchema, { signal });
}

export const phoneSetupCloud = {
  start: (body: SetupRequest, signal?: AbortSignal) =>
    apiRequest(sessionsPath, setupStartSchema, { method: 'POST', body, signal }),
  read: (id: string, signal?: AbortSignal) =>
    apiRequest(`${sessionsPath}/${z.string().uuid().parse(id)}`, setupReceiptSchema, { signal }),
  commit: (id: string, signal?: AbortSignal) =>
    apiRequest(`${sessionsPath}/${z.string().uuid().parse(id)}`, setupReceiptSchema, {
      method: 'POST',
      body: { monitoring_acknowledged: true },
      signal,
    }),
  revoke: (id: string) =>
    apiRequest(`${sessionsPath}/${z.string().uuid().parse(id)}`, setupReceiptSchema, {
      method: 'DELETE',
    }),
};
