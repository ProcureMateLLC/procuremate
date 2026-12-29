import { phoneSetupLocal, PhoneSetupProblem } from '../phone-camera-local';

jest.mock('expo-crypto', () => ({ randomUUID: () => '11111111-1111-4111-8111-111111111111' }));
const mockNative = {
  isAvailable: () => true,
  open: jest.fn(),
  request: jest.fn(),
  close: jest.fn(),
};
jest.mock('expo', () => ({
  requireOptionalNativeModule: () => ({
    isAvailable: () => mockNative.isAvailable(),
    open: (...args: unknown[]) => mockNative.open(...args),
    request: (...args: unknown[]) => mockNative.request(...args),
    close: (...args: unknown[]) => mockNative.close(...args),
  }),
}));
beforeEach(() => jest.clearAllMocks());

test('camera login stays in the bounded native request and preview stays in memory', async () => {
  mockNative.request.mockResolvedValueOnce({
    status: 200,
    contentType: 'application/json',
    body: '{"ok":true,"preview_started":true}',
  });
  const login = { key: 'camera-key', username: 'synthetic-user', password: 'synthetic-secret' };
  await expect(
    phoneSetupLocal.request('handle', 'credentials', login, 'local-token'),
  ).resolves.toEqual({ ok: true, preview_started: true });
  expect(mockNative.request).toHaveBeenCalledWith(
    'handle',
    'credentials',
    JSON.stringify(login),
    'local-token',
  );
  mockNative.request.mockResolvedValueOnce({
    status: 200,
    contentType: 'image/jpeg',
    body: 'c3ludGhldGlj',
  });
  await expect(
    phoneSetupLocal.request('handle', 'preview', { key: 'camera-key' }, 'local-token'),
  ).resolves.toBe('data:image/jpeg;base64,c3ludGhldGlj');
});

test('fixed native and camera errors propagate without exposing response contents', async () => {
  mockNative.request.mockResolvedValueOnce({ error: 'certificate_rejected' });
  await expect(phoneSetupLocal.request('handle', 'preview', {}, 'token')).rejects.toEqual(
    new PhoneSetupProblem('certificate_rejected'),
  );
  mockNative.request.mockResolvedValueOnce({
    status: 429,
    contentType: 'application/json',
    body: '{"error":"authentication_cooldown"}',
  });
  await expect(phoneSetupLocal.request('handle', 'credentials', {}, 'token')).rejects.toEqual(
    new PhoneSetupProblem('authentication_cooldown'),
  );
});

test('JPEG responses are accepted only for the preview purpose', async () => {
  mockNative.request.mockResolvedValue({
    status: 200,
    contentType: 'image/jpeg',
    body: 'c3ludGhldGlj',
  });
  await expect(phoneSetupLocal.request('handle', 'authorize', {}, null)).rejects.toEqual(
    new PhoneSetupProblem('invalid_response'),
  );
});
