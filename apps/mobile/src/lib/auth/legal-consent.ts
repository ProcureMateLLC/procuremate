import { readLegalConsent, legalConsentMetadata } from '@procuremate/shared-types';
import { z } from 'zod';
import { apiRequest } from '../api/client';
import { isApiProblem } from '../api/envelope';
import { authStorageMutationMutex } from './auth-mutex';
import { authClient } from './client';

const consentSchema = z
  .object({ userId: z.string().min(1), version: z.string().min(1), accepted: z.boolean() })
  .strict();
export type LegalConsentStatus = z.infer<typeof consentSchema>;

// Like bootstrap, this account-level auth read is uncached and precedes any
// organization-scoped product queries. The server owns the current version.
export async function loadLegalConsent(): Promise<LegalConsentStatus> {
  try {
    return await apiRequest('/api/mobile/auth/consent', consentSchema);
  } catch (error) {
    if (isApiProblem(error) && (error.kind === 'offline' || error.kind === 'timeout')) {
      const { data, error: sessionError } = await authClient.auth.getSession();
      const user = data.session?.user;
      const consent = readLegalConsent(user?.user_metadata);
      // Preserve offline use only with this account's already-persisted record.
      if (!sessionError && user && consent) {
        return { userId: user.id, version: consent.version, accepted: true };
      }
    }
    throw error;
  }
}

export async function acceptLegalConsent(userId: string, version: string): Promise<void> {
  await authStorageMutationMutex.runMutationExclusive(async (guard) => {
    const { data, error: sessionError } = await authClient.auth.getSession();
    guard.assertCurrent();
    if (sessionError || data.session?.user.id !== userId) throw new Error('Account changed');
    const { error } = await authClient.auth.updateUser({
      data: legalConsentMetadata(version, new Date().toISOString()),
    });
    guard.assertCurrent();
    if (error) throw error;
  });
}
