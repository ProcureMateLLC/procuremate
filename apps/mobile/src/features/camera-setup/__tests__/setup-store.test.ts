import * as SecureStore from 'expo-secure-store';

import { createSetupStore } from '../setup-store';

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
}));

const now = 1_800_000_000_000;
const request = {
  request_id: '11111111-1111-4111-8111-111111111111',
  agent_id: '22222222-2222-4222-8222-222222222222',
  nonce: 'a'.repeat(64),
};
const scope = { userId: 'user-a', organizationId: 'org-a' };
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => jest.restoreAllMocks());

test('stores only the short-lived retry material in device-only, user/org-scoped storage', async () => {
  const value = { request, expiresAt: now + 300_000 };
  await createSetupStore(scope).write(value);
  expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
    'pm.phone-setup.user-a.org-a',
    JSON.stringify(value),
    { keychainAccessible: 'device-only' },
  );
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify(value));
  await expect(createSetupStore(scope).read()).resolves.toEqual(value);
  await createSetupStore({ ...scope, organizationId: 'org-b' }).read();
  expect(SecureStore.getItemAsync).toHaveBeenLastCalledWith('pm.phone-setup.user-a.org-b');
  await createSetupStore({ ...scope, userId: 'user-b' }).clear();
  expect(SecureStore.deleteItemAsync).toHaveBeenLastCalledWith('pm.phone-setup.user-b.org-a');
});

test.each([
  'not-json',
  JSON.stringify({ request, expiresAt: now }),
  JSON.stringify({ request, expiresAt: now + 302_000 }),
  JSON.stringify({ request, expiresAt: now + 1_000, password: 'must-not-persist' }),
  JSON.stringify({ request: { ...request, nonce: 'bad' }, expiresAt: now + 1_000 }),
])('invalid or expired retry material is discarded', async (stored) => {
  jest.mocked(SecureStore.getItemAsync).mockResolvedValue(stored);
  await expect(createSetupStore(scope).read()).resolves.toBeNull();
  expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('pm.phone-setup.user-a.org-a');
});
