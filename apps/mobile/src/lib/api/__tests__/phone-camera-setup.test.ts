import { apiRequest } from '../client';
import { isPrivateCameraAddress, phoneSetupCloud, setupReceiptSchema } from '../phone-camera-setup';

jest.mock('../client', () => ({ apiRequest: jest.fn().mockResolvedValue({}) }));
const id = '11111111-1111-4111-8111-111111111111';

test('cloud setup uses the dedicated mobile route and explicit monitoring consent only', async () => {
  await phoneSetupCloud.commit(id);
  expect(apiRequest).toHaveBeenCalledWith(
    `/api/mobile/cameras/setup-sessions/${id}`,
    setupReceiptSchema,
    { method: 'POST', body: { monitoring_acknowledged: true }, signal: undefined },
  );
  await phoneSetupCloud.revoke(id);
  expect(apiRequest).toHaveBeenLastCalledWith(
    `/api/mobile/cameras/setup-sessions/${id}`,
    setupReceiptSchema,
    { method: 'DELETE' },
  );
});

test.each([
  '127.0.0.1',
  '169.254.1.1',
  '8.8.8.8',
  '192.168.1.0',
  '192.168.1.255',
  '192.168.001.2',
  '10.1.2.3@evil.test',
  '192.168.1.2/preview',
  '::1',
])('rejects unsupported endpoint %s', (value) => {
  expect(isPrivateCameraAddress(value)).toBe(false);
});
test.each(['10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.20'])(
  'accepts canonical facility address %s',
  (value) => {
    expect(isPrivateCameraAddress(value)).toBe(true);
  },
);

test('path injection cannot reach the mobile transport', () => {
  jest.mocked(apiRequest).mockClear();
  expect(() => phoneSetupCloud.commit('../inventory')).toThrow();
  expect(apiRequest).not.toHaveBeenCalled();
});
