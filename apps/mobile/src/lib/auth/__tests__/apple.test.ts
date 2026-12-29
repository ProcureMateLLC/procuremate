import * as AppleAuthentication from 'expo-apple-authentication';
import * as Crypto from 'expo-crypto';
import { signInWithApple } from '../apple';
import { authStorageMutationMutex } from '../auth-mutex';
import { authClient } from '../client';

jest.mock('expo-apple-authentication', () => ({
  signInAsync: jest.fn(),
  formatFullName: jest.fn(() => 'Alex Stone'),
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
}));
jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(),
  digestStringAsync: jest.fn(async () => 'hashed-nonce'),
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
}));
jest.mock('../client', () => ({
  authClient: {
    auth: {
      signInWithIdToken: jest.fn(),
      updateUser: jest.fn(),
    },
  },
}));

const credential = { identityToken: 'test-token', state: 'test-state', fullName: null };
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(Crypto.randomUUID).mockReturnValueOnce('raw-nonce').mockReturnValueOnce('test-state');
  jest
    .mocked(AppleAuthentication.signInAsync)
    .mockResolvedValue(credential as AppleAuthentication.AppleAuthenticationCredential);
  jest.mocked(authClient.auth.signInWithIdToken).mockResolvedValue({
    data: {
      session: { access_token: 'test-session' },
      user: { id: 'test-user', user_metadata: {} },
    },
    error: null,
  } as Awaited<ReturnType<typeof authClient.auth.signInWithIdToken>>);
  jest
    .mocked(authClient.auth.updateUser)
    .mockResolvedValue({ data: { user: null }, error: null } as unknown as Awaited<
      ReturnType<typeof authClient.auth.updateUser>
    >);
});

it('binds the native grant to a fresh hashed nonce and exchanges the raw nonce with Supabase', async () => {
  await expect(signInWithApple()).resolves.toBe('signed_in');
  expect(Crypto.digestStringAsync).toHaveBeenCalledWith('SHA-256', 'raw-nonce');
  expect(AppleAuthentication.signInAsync).toHaveBeenCalledWith(
    expect.objectContaining({ nonce: 'hashed-nonce', state: 'test-state' }),
  );
  expect(authClient.auth.signInWithIdToken).toHaveBeenCalledWith({
    provider: 'apple',
    token: 'test-token',
    nonce: 'raw-nonce',
  });
});
it.each([{ identityToken: null }, { state: 'wrong-request' }])(
  'rejects an unbound or missing grant: %j',
  async (change) => {
    jest.mocked(AppleAuthentication.signInAsync).mockResolvedValue({
      ...credential,
      ...change,
    } as AppleAuthentication.AppleAuthenticationCredential);
    await expect(signInWithApple()).rejects.toThrow('valid sign-in response');
    expect(authClient.auth.signInWithIdToken).not.toHaveBeenCalled();
  },
);
it('treats cancellation as a normal return without creating a session', async () => {
  jest.mocked(AppleAuthentication.signInAsync).mockRejectedValue({ code: 'ERR_REQUEST_CANCELED' });
  await expect(signInWithApple()).resolves.toBe('cancelled');
  expect(authClient.auth.signInWithIdToken).not.toHaveBeenCalled();
});
it('does not exchange a delayed native grant after logout begins', async () => {
  let deliver!: (value: AppleAuthentication.AppleAuthenticationCredential) => void;
  let opened!: () => void;
  const opening = new Promise<void>((resolve) => {
    opened = resolve;
  });
  jest.mocked(AppleAuthentication.signInAsync).mockImplementation(() => {
    opened();
    return new Promise((resolve) => {
      deliver = resolve;
    });
  });
  const pending = signInWithApple();
  const rejected = expect(pending).rejects.toThrow('session is ending');
  await opening;
  const teardown = authStorageMutationMutex.beginTeardown();
  deliver(credential as AppleAuthentication.AppleAuthenticationCredential);
  await rejected;
  await teardown.finish();
  expect(authClient.auth.signInWithIdToken).not.toHaveBeenCalled();
});
it('saves the first-grant name without making a metadata failure block sign-in', async () => {
  jest.mocked(AppleAuthentication.signInAsync).mockResolvedValue({
    ...credential,
    fullName: { givenName: 'Alex', familyName: 'Stock' },
  } as AppleAuthentication.AppleAuthenticationCredential);
  jest.mocked(authClient.auth.updateUser).mockRejectedValue(new Error('offline'));
  await expect(signInWithApple()).resolves.toBe('signed_in');
  expect(authClient.auth.updateUser).toHaveBeenCalledWith({ data: { name: 'Alex Stone' } });
});
