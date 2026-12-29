import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createDirectUpload: vi.fn(),
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/uploads/server', () => ({ createDirectUpload: mocks.createDirectUpload }));

import { POST } from '../route';

const organizationId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const replayId = 'pm-shelf-upload-v1.44444444-4444-4444-8444-444444444444.4096.jpeg';
const objectName = 'shelf-photo-jpeg-44444444-4444-4444-8444-444444444444-4096.jpg';
const ownKey = `${organizationId}/${userId}/scans/${objectName}`;
const invoiceReplayId = 'pm-invoice-upload-v1.55555555-5555-4555-8555-555555555555.4096.pdf';
const invoiceKey = `org/${organizationId}/mobile/${userId}/invoice-55555555-5555-4555-8555-555555555555-4096.pdf`;

function request(
  body: unknown = {
    byte_size: 4096,
    file_name: 'capture.jpg',
    mime: 'image/jpeg',
    resource: 'shelf-photo',
  },
  version = String(MOBILE_API_VERSION),
  requestId = replayId,
): NextRequest {
  return new Request('https://www.procuremateai.com/api/mobile/uploads/sign', {
    method: 'POST',
    headers: {
      authorization: 'Bearer mobile-jwt',
      'content-type': 'application/json',
      'x-client-request-id': requestId,
      origin: 'https://attacker.example',
      'X-ProcureMate-Mobile-Version': version,
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ organizationId, role: 'staff', userId });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createDirectUpload.mockResolvedValue({
    bucket: 'org-uploads',
    key: ownKey,
    token: 'signed-token',
  });
});

describe('POST /api/mobile/uploads/sign', () => {
  it('orders bearer session, mobile version, rate, and billing guards before signing', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    expect((await POST(request(undefined, '0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();

    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await POST(request())).status).toBe(402);
    expect(mocks.createDirectUpload).not.toHaveBeenCalled();
  });

  it('derives organization and user on the server for an exact shelf-photo request', async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, userId);
    expect(mocks.createDirectUpload).toHaveBeenCalledWith({
      resource: 'shelf-photo',
      orgId: organizationId,
      userId,
      fileName: 'capture.jpg',
      mime: 'image/jpeg',
      replayId,
    });
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { bucket: 'org-uploads', key: ownKey, token: 'signed-token' },
    });
  });

  it.each([
    [{ resource: 'shelf-photo', file_name: 'capture.jpg', byte_size: 0, mime: 'image/jpeg' }, 422],
    [
      {
        resource: 'shelf-photo',
        file_name: 'capture.jpg',
        byte_size: 8 * 1024 * 1024 + 1,
        mime: 'image/jpeg',
      },
      413,
    ],
    [
      { resource: 'shelf-photo', file_name: 'capture.gif', byte_size: 4096, mime: 'image/gif' },
      422,
    ],
    [{ resource: 'invoice', file_name: 'invoice.exe', byte_size: 4096, mime: 'image/gif' }, 422],
    [{ resource: 'invoice', file_name: 'invoice.pdf', byte_size: 4096 }, 422],
    [
      {
        resource: 'invoice',
        file_name: 'invoice.pdf',
        byte_size: 4096,
        mime: 'application/pdf',
        organization_id: 'attacker-org',
      },
      422,
    ],
    [
      {
        resource: 'shelf-photo',
        file_name: 'capture.jpg',
        byte_size: 4096,
        mime: 'image/jpeg',
        key: 'attacker/key.jpg',
      },
      422,
    ],
  ])('rejects an invalid or identity-bearing body %#', async (body, status) => {
    const response = await POST(request(body));

    expect(response.status).toBe(status);
    expect(mocks.createDirectUpload).not.toHaveBeenCalled();
  });

  it('signs a replay-safe invoice key inside the authenticated organization and user scope', async () => {
    mocks.createDirectUpload.mockResolvedValueOnce({
      bucket: 'invoices',
      key: invoiceKey,
      token: 'signed-token',
    });
    const response = await POST(
      request(
        {
          resource: 'invoice',
          file_name: 'invoice.pdf',
          mime: 'application/pdf',
          byte_size: 4096,
        },
        String(MOBILE_API_VERSION),
        invoiceReplayId,
      ),
    );

    expect(response.status).toBe(200);
    expect(mocks.createDirectUpload).toHaveBeenCalledWith({
      resource: 'invoice',
      orgId: organizationId,
      userId,
      fileName: 'invoice.pdf',
      mime: 'application/pdf',
      replayId: invoiceReplayId,
    });
  });

  it('rejects a replay identity whose bound byte fingerprint differs from the body', async () => {
    const response = await POST(
      request({
        resource: 'shelf-photo',
        file_name: 'capture.jpg',
        byte_size: 2048,
        mime: 'image/jpeg',
      }),
    );

    expect(response.status).toBe(422);
    expect(mocks.createDirectUpload).not.toHaveBeenCalled();
  });

  it('requires JSON and rejects a declared oversized signing body before parsing', async () => {
    const nonJson = request();
    nonJson.headers.set('content-type', 'text/plain');
    expect((await POST(nonJson)).status).toBe(415);

    const oversized = request();
    oversized.headers.set('content-length', '9000');
    expect((await POST(oversized)).status).toBe(413);
    expect(mocks.createDirectUpload).not.toHaveBeenCalled();
  });

  it('rejects an oversized signing body even when its length is not declared', async () => {
    const oversized = request();
    oversized.headers.delete('content-length');
    const response = await POST(
      new Request(oversized.url, {
        body: 'x'.repeat(9_000),
        headers: oversized.headers,
        method: 'POST',
      }) as NextRequest,
    );

    expect(response.status).toBe(413);
    expect(mocks.createDirectUpload).not.toHaveBeenCalled();
  });

  it.each([
    {
      bucket: 'invoices',
      key: ownKey,
      token: 'signed-token',
    },
    {
      bucket: 'org-uploads',
      key: `99999999-9999-4999-8999-999999999999/${userId}/scans/file.jpg`,
      token: 'signed-token',
    },
    {
      bucket: 'org-uploads',
      key: `${organizationId}/99999999-9999-4999-8999-999999999999/scans/file.jpg`,
      token: 'signed-token',
    },
    {
      bucket: 'org-uploads',
      key: `${organizationId}/${userId}/scans/../file.jpg`,
      token: 'signed-token',
    },
    {
      bucket: 'org-uploads',
      key: `${organizationId}/${userId}/scans/%2e%2e%2ffile.jpg`,
      token: 'signed-token',
    },
  ])('fails closed if the signer returns a key outside the authenticated scope', async (ticket) => {
    mocks.createDirectUpload.mockResolvedValueOnce(ticket);

    const response = await POST(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });

  it('returns the standard malformed-body envelope without invoking the signer', async () => {
    const malformed = new Request('https://www.procuremateai.com/api/mobile/uploads/sign', {
      method: 'POST',
      headers: {
        authorization: 'Bearer mobile-jwt',
        'content-type': 'application/json',
        'X-ProcureMate-Mobile-Version': String(MOBILE_API_VERSION),
      },
      body: '{',
    }) as NextRequest;

    const response = await POST(malformed);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Malformed request body', code: 'bad_json' },
    });
    expect(mocks.createDirectUpload).not.toHaveBeenCalled();
  });
});
