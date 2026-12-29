import * as AppleAuthentication from 'expo-apple-authentication';
import * as Crypto from 'expo-crypto';

import { authStorageMutationMutex } from './auth-mutex';
import { authClient } from './client';

export async function signInWithApple(): Promise<'signed_in' | 'cancelled'> {
  return authStorageMutationMutex.runMutationExclusive(async (guard) => {
    const nonce = Crypto.randomUUID();
    const state = Crypto.randomUUID();
    const hashedNonce = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, nonce);
    guard.assertCurrent();
    let credential: AppleAuthentication.AppleAuthenticationCredential;
    try {
      credential = await AppleAuthentication.signInAsync({
        nonce: hashedNonce,
        state,
        requestedScopes: [
          AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
          AppleAuthentication.AppleAuthenticationScope.EMAIL,
        ],
      });
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ERR_REQUEST_CANCELED'
      ) {
        return 'cancelled';
      }
      throw error;
    }
    guard.assertCurrent();
    if (credential.state !== state || !credential.identityToken) {
      throw new Error('Apple did not return a valid sign-in response. Please try again.');
    }
    const { data, error } = await authClient.auth.signInWithIdToken({
      provider: 'apple',
      token: credential.identityToken,
      nonce,
    });
    guard.assertCurrent();
    if (error !== null) throw error;
    if (data.session === null || data.user === null)
      throw new Error('Apple sign-in did not create a session.');

    // Apple only shares the name on the first grant. Keep existing profile names.
    if (credential.fullName !== null && !data.user.user_metadata.name) {
      const name = AppleAuthentication.formatFullName(credential.fullName).trim();
      if (name !== '') {
        // A profile update must not turn a successful sign-in into a dead end.
        await authClient.auth.updateUser({ data: { name } }).catch(() => undefined);
        guard.assertCurrent();
      }
    }
    return 'signed_in';
  });
}
