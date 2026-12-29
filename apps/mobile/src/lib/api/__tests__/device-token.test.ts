import { registerIosDeviceToken, unregisterIosDeviceToken } from '../device-token';

const token = '0123456789abcdef0123456789abcdef';

it('registers and unregisters one native APNs token without client-owned tenant fields', async () => {
  const request = jest
    .fn()
    .mockResolvedValueOnce({ registered: true })
    .mockResolvedValueOnce({ unregistered: true });
  const client = { request };

  await expect(registerIosDeviceToken(token, { client })).resolves.toEqual({ registered: true });
  await expect(unregisterIosDeviceToken(token, { client })).resolves.toEqual({
    unregistered: true,
  });

  expect(request).toHaveBeenNthCalledWith(1, '/api/mobile/device-token', expect.anything(), {
    body: { platform: 'ios', token },
    method: 'POST',
  });
  expect(request).toHaveBeenNthCalledWith(2, '/api/mobile/device-token', expect.anything(), {
    body: { platform: 'ios', token },
    method: 'DELETE',
  });
});

it('rejects malformed tokens before making an authenticated request', () => {
  const request = jest.fn();
  expect(() => registerIosDeviceToken('short', { client: { request } })).toThrow();
  expect(request).not.toHaveBeenCalled();
});
