// @vitest-environment node
import { EventEmitter } from 'node:events';
import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_NEEDS_REVIEW_URL } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), client: vi.fn(), warn: vi.fn() }));
vi.mock('node:http2', () => ({ default: { connect: mocks.connect } }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: mocks.client }));
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn } }));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({
    APNS_KEY_ID: 'test-key',
    APNS_TEAM_ID: 'test-team',
    APNS_KEY_P8: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    APNS_BUNDLE_ID: 'com.procuremate.app',
    APNS_HOST: 'https://api.push.apple.com',
  }),
}));

import { notifyOrgNeedsReview } from '../dispatch';

// A fresh ephemeral key exercises the real JWT signer without an Apple credential.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
let session: EventEmitter & {
  request: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};
let stream: EventEmitter & { setEncoding: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
let query: { select: ReturnType<typeof vi.fn>; eq: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  stream = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), end: vi.fn() });
  session = Object.assign(new EventEmitter(), {
    request: vi.fn(() => stream),
    destroy: vi.fn(),
  });
  mocks.connect.mockReturnValue(session);
  query = { select: vi.fn(), eq: vi.fn() };
  query.select.mockReturnValue(query);
  query.eq.mockReturnValueOnce(query).mockResolvedValueOnce({ data: [{ token: 'test-device' }] });
  mocks.client.mockReturnValue({ from: vi.fn(() => query) });
});

afterEach(() => vi.useRealTimers());

async function beginSend() {
  const sending = notifyOrgNeedsReview('test-org', 2);
  await Promise.resolve();
  expect(session.request).toHaveBeenCalledOnce();
  return { sending };
}

describe('configured APNs delivery', () => {
  it('signs a valid provider token and sends only the requested organization’s iOS devices', async () => {
    const { sending } = await beginSend();
    const headers = session.request.mock.calls[0]?.[0] as Record<string, string>;
    const jwt = headers.authorization!.replace('bearer ', '');
    const [header, payload, signature] = jwt.split('.');
    expect(
      verify(
        'SHA256',
        Buffer.from(`${header}.${payload}`),
        {
          key: publicKey,
          dsaEncoding: 'ieee-p1363',
        },
        Buffer.from(signature!, 'base64url'),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({
      alg: 'ES256',
      kid: 'test-key',
    });
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toMatchObject({
      iss: 'test-team',
    });
    expect(query.eq.mock.calls).toEqual([
      ['organization_id', 'test-org'],
      ['platform', 'ios'],
    ]);
    expect(headers).toMatchObject({
      'apns-topic': 'com.procuremate.app',
      ':path': '/3/device/test-device',
    });
    expect(JSON.parse(stream.end.mock.calls[0]?.[0] as string)).toMatchObject({
      aps: { badge: 2, alert: { body: '2 detections to review' } },
      route: MOBILE_NEEDS_REVIEW_URL,
    });
    stream.emit('response', { ':status': 200 });
    stream.emit('end');
    await sending;
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(session.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a stalled connection without rejecting the completed inventory operation', async () => {
    const { sending } = await beginSend();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(sending).resolves.toBeUndefined();
    expect(session.destroy).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith('apns send failed', {
      error: 'APNs request timed out',
    });
  });

  it.each(['session-error', 'session-close', 'stream-error', 'stream-close', 'rejected'])(
    'contains %s and releases the connection',
    async (failure) => {
      const { sending } = await beginSend();
      if (failure === 'session-error') session.emit('error', new Error('connection failed'));
      if (failure === 'session-close') session.emit('close');
      if (failure === 'stream-error') stream.emit('error', new Error('stream failed'));
      if (failure === 'stream-close') stream.emit('close');
      if (failure === 'rejected') {
        stream.emit('response', { ':status': 403 });
        stream.emit('end');
      }
      await expect(sending).resolves.toBeUndefined();
      expect(session.destroy).toHaveBeenCalledOnce();
      expect(mocks.warn).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
