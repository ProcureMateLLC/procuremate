import * as SecureStore from 'expo-secure-store';
import { z } from 'zod';

import type { SetupRequest } from '../../lib/api/phone-camera-setup';
import type { MobileProductQueryScope } from '../../lib/query/query-key';

export type PendingPhoneSetup = { request: SetupRequest; expiresAt: number };
export interface SetupStore {
  read(): Promise<PendingPhoneSetup | null>;
  write(value: PendingPhoneSetup): Promise<void>;
  clear(): Promise<void>;
}
const pendingSchema = z
  .object({
    request: z
      .object({
        request_id: z.string().uuid(),
        agent_id: z.string().uuid(),
        nonce: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict(),
    expiresAt: z.number().finite(),
  })
  .strict();

/** Only the short-lived retry key/nonce survive a phone restart, never video or a camera login. */
export function createSetupStore(scope: MobileProductQueryScope): SetupStore {
  const key = `pm.phone-setup.${scope.userId}.${scope.organizationId}`;
  return {
    async read() {
      const value = await SecureStore.getItemAsync(key);
      if (!value) return null;
      let decoded: unknown;
      try {
        decoded = JSON.parse(value);
      } catch {
        decoded = null;
      }
      const parsed = pendingSchema.safeParse(decoded);
      if (
        !parsed.success ||
        parsed.data.expiresAt <= Date.now() ||
        parsed.data.expiresAt > Date.now() + 301_000
      ) {
        await SecureStore.deleteItemAsync(key);
        return null;
      }
      return parsed.data;
    },
    write: (value) =>
      SecureStore.setItemAsync(key, JSON.stringify(pendingSchema.parse(value)), {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      }),
    clear: () => SecureStore.deleteItemAsync(key),
  };
}
