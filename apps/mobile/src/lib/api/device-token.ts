import { z } from 'zod';

import { apiRequest, type ApiClient } from './client';

type DeviceTokenClient = Pick<ApiClient, 'request'>;
type DeviceTokenOptions = Readonly<{
  client?: DeviceTokenClient;
  signal?: AbortSignal;
}>;

const tokenSchema = z.string().trim().min(16).max(4096);
const registrationSchema = z.object({ registered: z.literal(true) }).strict();
const deregistrationSchema = z.object({ unregistered: z.literal(true) }).strict();

export function registerIosDeviceToken(
  token: string,
  { client = defaultDeviceTokenClient, signal }: DeviceTokenOptions = {},
): Promise<{ registered: true }> {
  return client.request('/api/mobile/device-token', registrationSchema, {
    body: { platform: 'ios', token: tokenSchema.parse(token) },
    method: 'POST',
    signal,
  });
}

export function unregisterIosDeviceToken(
  token: string,
  { client = defaultDeviceTokenClient, signal }: DeviceTokenOptions = {},
): Promise<{ unregistered: true }> {
  return client.request('/api/mobile/device-token', deregistrationSchema, {
    body: { platform: 'ios', token: tokenSchema.parse(token) },
    method: 'DELETE',
    signal,
  });
}

const defaultDeviceTokenClient: DeviceTokenClient = {
  request: (path, schema, options) => apiRequest(path, schema, options),
};
