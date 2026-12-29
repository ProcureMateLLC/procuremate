import * as Sentry from '@sentry/react-native';

import { initNativeObservability } from '../sentry';

jest.mock('@sentry/react-native', () => ({ init: jest.fn(), setUser: jest.fn() }));

const init = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
});

it('reports nothing when no DSN is configured', () => {
  expect(initNativeObservability({ dsn: undefined, init })).toBe(false);
  expect(init).not.toHaveBeenCalled();
  expect(Sentry.setUser).not.toHaveBeenCalled();
});

it('starts reporting with camera-safe defaults when a DSN is present', () => {
  expect(initNativeObservability({ dsn: 'https://key@example.ingest.sentry.io/1', init })).toBe(
    true,
  );

  const options = init.mock.calls[0]?.[0];
  expect(options).toMatchObject({
    dsn: 'https://key@example.ingest.sentry.io/1',
    sendDefaultPii: false,
    attachScreenshot: false,
    attachViewHierarchy: false,
  });
  expect(Sentry.setUser).toHaveBeenCalledWith({ ip_address: '0.0.0.0' });
  expect(init.mock.invocationCallOrder[0]).toBeLessThan(
    jest.mocked(Sentry.setUser).mock.invocationCallOrder[0]!,
  );
});

it('scrubs an outgoing event before it leaves the device', () => {
  initNativeObservability({ dsn: 'https://key@example.ingest.sentry.io/1', init });
  const { beforeSend } = init.mock.calls[0]?.[0] ?? {};

  const sent = beforeSend({
    user: { id: 'user-1', email: 'alex@example.com' },
    message: 'upload failed for file:///var/mobile/captures/capture-1.jpg',
    extra: { accessToken: 'aaa.bbb.ccc', roomId: 'room-1' },
  });

  expect(sent.user).toEqual({ id: 'user-1', email: '[redacted]', ip_address: '0.0.0.0' });
  expect(sent.message).toBe('upload failed for [redacted path]');
  expect(sent.extra).toEqual({ accessToken: '[redacted]', roomId: 'room-1' });
});

it('scrubs a breadcrumb before it is recorded', () => {
  initNativeObservability({ dsn: 'https://key@example.ingest.sentry.io/1', init });
  const { beforeBreadcrumb } = init.mock.calls[0]?.[0] ?? {};

  const crumb = beforeBreadcrumb({
    message: 'queued file:///var/mobile/captures/capture-1.jpg',
    data: { privateFilePath: '/data/user/0/com.procuremate.app/files/captures/a.jpg' },
  });

  expect(crumb.message).toBe('queued [redacted path]');
  expect(crumb.data.privateFilePath).toBe('[redacted path]');
});

it('filters performance transactions separately from crash events', () => {
  initNativeObservability({ dsn: 'https://key@example.ingest.sentry.io/1', init });
  const { beforeSendTransaction } = init.mock.calls[0]?.[0] ?? {};
  const sent = beforeSendTransaction({
    type: 'transaction',
    transaction: 'inventory',
    spans: [
      {
        description: 'POST https://api.example.com/upload?signature=private-signature',
        data: { file: 'file:///var/mobile/captures/a.jpg' },
      },
    ],
  });
  expect(sent.type).toBe('transaction');
  expect(sent.transaction).toBe('inventory');
  expect(sent.spans[0]).toEqual({
    description: 'POST https://api.example.com/upload',
    data: { file: '[redacted path]' },
  });
});

it('scrubs a span even when it is sent outside a transaction', () => {
  initNativeObservability({ dsn: 'https://key@example.ingest.sentry.io/1', init });
  const { beforeSendSpan } = init.mock.calls[0]?.[0] ?? {};
  expect(
    beforeSendSpan({
      span_id: 'test-span',
      description: 'GET https://api.example.com/upload?token=private',
      data: { authorization: 'private' },
    }),
  ).toEqual({
    span_id: 'test-span',
    description: 'GET https://api.example.com/upload',
    data: { authorization: '[redacted]' },
  });
});
