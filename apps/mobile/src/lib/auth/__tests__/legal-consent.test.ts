import { legalConsentMetadata } from '@procuremate/shared-types';
import { acceptLegalConsent, loadLegalConsent } from '../legal-consent';
import { authClient } from '../client';
import { apiRequest } from '../../api/client';

jest.mock('../client', () => ({
  authClient: { auth: { getSession: jest.fn(), updateUser: jest.fn() } },
}));
jest.mock('../../api/client', () => ({ apiRequest: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(authClient.auth.getSession).mockResolvedValue({
    data: { session: { user: { id: 'user-1', user_metadata: {} } } },
    error: null,
  } as never);
  jest
    .mocked(authClient.auth.updateUser)
    .mockResolvedValue({ data: { user: null }, error: null } as never);
});
it('saves only for the account which was shown the consent screen', async () => {
  await expect(acceptLegalConsent('other-user', 'current')).rejects.toThrow('Account changed');
  expect(authClient.auth.updateUser).not.toHaveBeenCalled();
  await acceptLegalConsent('user-1', 'current');
  expect(authClient.auth.updateUser).toHaveBeenCalledWith({
    data: { legal_consent: { version: 'current', accepted_at: expect.any(String) } },
  });
});
it('uses the current server policy and propagates failed acceptance writes', async () => {
  jest
    .mocked(apiRequest)
    .mockResolvedValue({ userId: 'user-1', version: 'server-newer-policy', accepted: false });
  expect(await loadLegalConsent()).toEqual({
    userId: 'user-1',
    version: 'server-newer-policy',
    accepted: false,
  });
  jest
    .mocked(authClient.auth.updateUser)
    .mockResolvedValue({ data: { user: null }, error: new Error('save failed') } as never);
  await expect(acceptLegalConsent('user-1', 'server-newer-policy')).rejects.toThrow('save failed');
});
it('keeps offline access after accepting a newer server policy but never invents acceptance', async () => {
  const offline = { kind: 'offline', message: 'You appear to be offline' };
  jest.mocked(apiRequest).mockRejectedValue(offline);
  await expect(loadLegalConsent()).rejects.toEqual(offline);
  jest.mocked(authClient.auth.getSession).mockResolvedValue({
    data: {
      session: {
        user: {
          id: 'user-1',
          user_metadata: legalConsentMetadata('server-newer-policy', '2026-09-27T00:00:00Z'),
        },
      },
    },
    error: null,
  } as never);
  expect(await loadLegalConsent()).toEqual({
    userId: 'user-1',
    version: 'server-newer-policy',
    accepted: true,
  });
});
