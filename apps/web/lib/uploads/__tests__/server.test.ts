// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  downloadMock,
  createSignedUploadUrlMock,
  fromMock,
  loggerWarnMock,
  protectionMock,
  accessMock,
} = vi.hoisted(() => ({
  downloadMock: vi.fn(),
  createSignedUploadUrlMock: vi.fn(),
  fromMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  protectionMock: vi.fn(),
  accessMock: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ storage: { from: fromMock }, rpc: protectionMock }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => ({ rpc: accessMock }) }));
vi.mock('@/lib/logger', () => ({
  logger: { warn: loggerWarnMock, error: vi.fn(), info: vi.fn() },
}));

import { REQUEST_BODY_MAX_BYTES } from '../limits';
import { UPLOAD_RESOURCES } from '../resources';
import { createDirectUpload, resolveUpload } from '../server';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  vi.clearAllMocks();
  protectionMock.mockResolvedValue({ data: false, error: null });
  accessMock.mockResolvedValue({ data: true, error: null });
  fromMock.mockReturnValue({
    download: downloadMock,
    createSignedUploadUrl: createSignedUploadUrlMock,
  });
});

function multipartRequest(file: File): Request {
  const form = new FormData();
  form.append('file', file);
  return new Request('http://test/api/inventory/photo-parse', { method: 'POST', body: form });
}

function jsonRequest(body: unknown): Request {
  return new Request('http://test/api/inventory/photo-parse', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('resolveUpload — multipart path', () => {
  it('returns the bytes of a small inline file', async () => {
    const req = multipartRequest(new File(['hello'], 'shelf.jpg', { type: 'image/jpeg' }));
    const result = await resolveUpload(req, { resource: 'shelf-photo', orgId: ORG });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.upload.bytes.toString()).toBe('hello');
    expect(result.upload.mime).toBe('image/jpeg');
    expect(result.upload.fileName).toBe('shelf.jpg');
    // Nothing was read from Storage — the bytes came in the request.
    expect(result.upload.storageKey).toBeNull();
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('rejects a missing file with 422', async () => {
    const req = new Request('http://test/x', { method: 'POST', body: new FormData() });
    const result = await resolveUpload(req, { resource: 'shelf-photo', orgId: ORG });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(422);
  });

  it('rejects an empty file with 422', async () => {
    const req = multipartRequest(new File([], 'empty.jpg', { type: 'image/jpeg' }));
    const result = await resolveUpload(req, { resource: 'shelf-photo', orgId: ORG });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(422);
  });

  it('tells an oversized inline upload to use the direct path', async () => {
    const oversized = new File(['x'.repeat(REQUEST_BODY_MAX_BYTES + 1)], 'huge.jpg', {
      type: 'image/jpeg',
    });
    const result = await resolveUpload(multipartRequest(oversized), {
      resource: 'shelf-photo',
      orgId: ORG,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(413);
    const body = (await result.response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('use_direct_upload');
  });
});

describe('resolveUpload — direct path tenant boundary', () => {
  it('reads back a key inside the caller’s own org', async () => {
    const key = UPLOAD_RESOURCES['shelf-photo'].buildKey({
      orgId: ORG,
      userId: USER,
      fileName: 'shelf.jpg',
      mime: 'image/jpeg',
    });
    downloadMock.mockResolvedValue({
      data: new Blob(['stored-bytes'], { type: 'image/jpeg' }),
      error: null,
    });

    const result = await resolveUpload(jsonRequest({ upload_key: key }), {
      resource: 'shelf-photo',
      orgId: ORG,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.upload.bytes.toString()).toBe('stored-bytes');
    expect(result.upload.storageKey).toBe(key);
    expect(downloadMock).toHaveBeenCalledWith(key);
  });

  it('REFUSES a key belonging to another org and never touches Storage', async () => {
    // The whole point of the guard: a browser can hand back any string, so a key
    // pointing into another tenant's prefix must be rejected BEFORE any read.
    const foreignKey = UPLOAD_RESOURCES['shelf-photo'].buildKey({
      orgId: OTHER_ORG,
      userId: USER,
      fileName: 'secret.jpg',
      mime: 'image/jpeg',
    });

    const result = await resolveUpload(jsonRequest({ upload_key: foreignKey }), {
      resource: 'shelf-photo',
      orgId: ORG,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(downloadMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalled();
  });

  it('optionally confines a deliberate shelf upload to the authenticated user prefix', async () => {
    const otherUserKey = UPLOAD_RESOURCES['shelf-photo'].buildKey({
      orgId: ORG,
      userId: '44444444-4444-4444-8444-444444444444',
      fileName: 'other-user.jpg',
      mime: 'image/jpeg',
    });
    const result = await resolveUpload(jsonRequest({ upload_key: otherUserKey }), {
      resource: 'shelf-photo',
      orgId: ORG,
      userId: USER,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(404);
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('answers a foreign key with 404, not 403, so it cannot be used to probe', async () => {
    const foreignKey = UPLOAD_RESOURCES.invoice.buildKey({
      orgId: OTHER_ORG,
      userId: USER,
      fileName: 'payroll.pdf',
      mime: 'application/pdf',
    });

    const result = await resolveUpload(jsonRequest({ upload_key: foreignKey }), {
      resource: 'invoice',
      orgId: ORG,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(404);
  });

  it('refuses a traversal key aimed out of the org prefix', async () => {
    const result = await resolveUpload(
      jsonRequest({ upload_key: `${ORG}/../${OTHER_ORG}/scans/x.jpg` }),
      { resource: 'shelf-photo', orgId: ORG },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(downloadMock).not.toHaveBeenCalled();
  });

  it('rejects a body with no upload_key', async () => {
    const result = await resolveUpload(jsonRequest({}), { resource: 'shelf-photo', orgId: ORG });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(422);
  });

  it('404s when the key validates but the object is gone', async () => {
    const key = UPLOAD_RESOURCES['shelf-photo'].buildKey({
      orgId: ORG,
      userId: USER,
      fileName: 'shelf.jpg',
      mime: 'image/jpeg',
    });
    downloadMock.mockResolvedValue({ data: null, error: { message: 'Object not found' } });

    const result = await resolveUpload(jsonRequest({ upload_key: key }), {
      resource: 'shelf-photo',
      orgId: ORG,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(404);
  });

  it('rejects a stored object that exceeds the resource ceiling', async () => {
    // The bucket is the only thing bounding a direct write, so the size has to be
    // re-checked once we know what actually landed there.
    const key = UPLOAD_RESOURCES.invoice.buildKey({
      orgId: ORG,
      userId: USER,
      fileName: 'huge.pdf',
      mime: 'application/pdf',
    });
    downloadMock.mockResolvedValue({
      data: new Blob(['x'.repeat(26 * 1024 * 1024)], { type: 'application/pdf' }),
      error: null,
    });

    const result = await resolveUpload(jsonRequest({ upload_key: key }), {
      resource: 'invoice',
      orgId: ORG,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(413);
  });
});

describe('captured purchase source privacy', () => {
  const key = `org/${ORG}/private-invoice.pdf`;
  it('blocks a staff or guest re-extraction before the service-role download', async () => {
    protectionMock.mockResolvedValue({ data: true, error: null });
    accessMock.mockResolvedValue({ data: false, error: null });
    const result = await resolveUpload(jsonRequest({ upload_key: key }), {
      resource: 'invoice',
      orgId: ORG,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(404);
    expect(downloadMock).not.toHaveBeenCalled();
    expect(protectionMock).toHaveBeenCalledWith('invoice_capture_source_protected_v1', {
      p_org: ORG,
      p_path: key,
    });
  });
  it('fails closed when protection lookup or authenticated access fails', async () => {
    for (const data of [null, true]) {
      protectionMock.mockResolvedValue({ data, error: data === null ? { message: 'down' } : null });
      accessMock.mockResolvedValue({ data: null, error: { message: 'denied' } });
      expect(
        (await resolveUpload(jsonRequest({ upload_key: key }), { resource: 'invoice', orgId: ORG }))
          .ok,
      ).toBe(false);
    }
    expect(downloadMock).not.toHaveBeenCalled();
  });
  it('allows a permitted operator and leaves uncaptured guest uploads available', async () => {
    downloadMock.mockResolvedValue({
      data: new Blob(['invoice'], { type: 'application/pdf' }),
      error: null,
    });
    for (const protectedSource of [true, false]) {
      protectionMock.mockResolvedValue({ data: protectedSource, error: null });
      expect(
        (await resolveUpload(jsonRequest({ upload_key: key }), { resource: 'invoice', orgId: ORG }))
          .ok,
      ).toBe(true);
    }
    expect(accessMock).toHaveBeenCalledTimes(1);
    expect(downloadMock).toHaveBeenCalledTimes(2);
  });
});

describe('createDirectUpload', () => {
  it('reuses one deterministic server-owned key for the same fingerprint-bound replay identity', async () => {
    createSignedUploadUrlMock.mockResolvedValue({ data: { token: 'tok_123' }, error: null });
    const args = {
      resource: 'shelf-photo' as const,
      orgId: ORG,
      userId: USER,
      fileName: 'capture.jpg',
      mime: 'image/jpeg',
      replayId: 'pm-shelf-upload-v1.44444444-4444-4444-8444-444444444444.4096.jpeg',
    };

    const first = await createDirectUpload(args);
    const replay = await createDirectUpload(args);

    expect(replay.key).toBe(first.key);
    expect(first.key).toBe(
      `${ORG}/${USER}/scans/shelf-photo-jpeg-44444444-4444-4444-8444-444444444444-4096.jpg`,
    );
    expect(createSignedUploadUrlMock).toHaveBeenNthCalledWith(1, first.key);
    expect(createSignedUploadUrlMock).toHaveBeenNthCalledWith(2, first.key);
  });

  it('signs a key derived from the caller, not from client input', async () => {
    createSignedUploadUrlMock.mockResolvedValue({ data: { token: 'tok_123' }, error: null });

    const ticket = await createDirectUpload({
      resource: 'shelf-photo',
      orgId: ORG,
      userId: USER,
      // A filename trying to escape the prefix must not influence the key's shape.
      fileName: '../../other-org/evil.jpg',
      mime: 'image/jpeg',
    });

    expect(ticket.bucket).toBe('org-uploads');
    expect(ticket.token).toBe('tok_123');
    expect(ticket.key.startsWith(`${ORG}/${USER}/scans/`)).toBe(true);
    expect(UPLOAD_RESOURCES['shelf-photo'].ownsKey(ticket.key, ORG)).toBe(true);
    expect(UPLOAD_RESOURCES['shelf-photo'].ownsKey(ticket.key, OTHER_ORG)).toBe(false);
  });

  it('throws when Storage will not issue a token', async () => {
    createSignedUploadUrlMock.mockResolvedValue({ data: null, error: { message: 'nope' } });

    await expect(
      createDirectUpload({
        resource: 'invoice',
        orgId: ORG,
        userId: USER,
        fileName: 'a.pdf',
        mime: 'application/pdf',
      }),
    ).rejects.toBeTruthy();
  });
});
