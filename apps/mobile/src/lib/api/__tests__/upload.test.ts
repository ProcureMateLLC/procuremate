import type { AuthorizedTransport } from '../authorized-transport';
import { createUploadClient, createExpoDirectUploader } from '../upload';

const organizationId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const scope = { organizationId, userId } as const;
const replayId = 'pm-shelf-upload-v1.44444444-4444-4444-8444-444444444444.4096.jpeg';
const objectName = 'shelf-photo-jpeg-44444444-4444-4444-8444-444444444444-4096.jpg';
const key = `${organizationId}/${userId}/scans/${objectName}`;
const invoiceReplayId = 'pm-invoice-upload-v1.55555555-5555-4555-8555-555555555555.4096.pdf';
const invoiceKey = `org/${organizationId}/mobile/${userId}/invoice-55555555-5555-4555-8555-555555555555-4096.pdf`;

function responseLease(response: Response) {
  return {
    dispose: jest.fn(),
    race: <T>(operation: Promise<T>) => operation,
    response,
    signal: new AbortController().signal,
    throwIfAborted: jest.fn(),
  };
}

function successfulTicket(overrides: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      ok: true,
      data: { bucket: 'org-uploads', key, token: 'signed-token', ...overrides },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function dependencies(response = successfulTicket(), uploadTimeoutMs = 60_000) {
  const lease = responseLease(response);
  const transport: AuthorizedTransport = { request: jest.fn().mockResolvedValue(lease) };
  const directUpload = jest.fn().mockResolvedValue(undefined);
  const readFile = jest.fn().mockResolvedValue({ byteSize: 4096, exists: true });
  return {
    client: createUploadClient({ directUpload, readFile, transport, uploadTimeoutMs }),
    directUpload,
    lease,
    readFile,
    transport,
  };
}

it('exactly parses a scoped signed ticket and uploads the private file with one stable replay key', async () => {
  const { client, directUpload, lease, transport } = dependencies();
  const signal = new AbortController().signal;

  await expect(
    client.uploadCapture({
      byteSize: 4096,
      fileName: 'capture.jpg',
      idempotencyKey: replayId,
      mime: 'image/jpeg',
      privateFilePath: 'file:///private/capture.jpg',
      scope,
      signal,
    }),
  ).resolves.toEqual({ bucket: 'org-uploads', key });

  expect(transport.request).toHaveBeenCalledWith('/api/mobile/uploads/sign', {
    body: JSON.stringify({
      byte_size: 4096,
      file_name: 'capture.jpg',
      mime: 'image/jpeg',
      resource: 'shelf-photo',
    }),
    headers: { 'Content-Type': 'application/json' },
    idempotencyKey: replayId,
    method: 'POST',
    signal,
    timeoutMs: 15_000,
  });
  expect(directUpload).toHaveBeenCalledWith({
    mime: 'image/jpeg',
    privateFilePath: 'file:///private/capture.jpg',
    replayId,
    signal: expect.any(AbortSignal),
    ticket: { bucket: 'org-uploads', key, token: 'signed-token' },
  });
  expect(lease.dispose).toHaveBeenCalledTimes(1);
  expect(directUpload.mock.calls[0]?.[0].signal).not.toBe(lease.signal);
});

it.each([
  successfulTicket({ extra: true }),
  successfulTicket({ bucket: 'invoices' }),
  successfulTicket({ key: `99999999-9999-4999-8999-999999999999/${userId}/scans/file.jpg` }),
  successfulTicket({ key: `${organizationId}/other-user/scans/file.jpg` }),
  successfulTicket({ key: `${organizationId}/${userId}/scans/../file.jpg` }),
  successfulTicket({ key: `${organizationId}/${userId}/scans/%2e%2e%2ffile.jpg` }),
  new Response(JSON.stringify({ ok: true, data: { bucket: 'org-uploads', key } }), { status: 200 }),
])('rejects a malformed or foreign ticket before any bytes leave the device', async (response) => {
  const { client, directUpload } = dependencies(response);

  await expect(
    client.uploadCapture({
      byteSize: 4096,
      fileName: 'capture.jpg',
      idempotencyKey: replayId,
      mime: 'image/jpeg',
      privateFilePath: 'file:///private/capture.jpg',
      scope,
    }),
  ).rejects.toMatchObject({ kind: 'incompatible' });
  expect(directUpload).not.toHaveBeenCalled();
});

it.each([
  [{ byteSize: 0, mime: 'image/jpeg' as const }, 'invalid_file'],
  [{ byteSize: 4096, mime: 'image/png' as never }, 'invalid_file'],
])('rejects invalid file metadata before requesting a ticket', async (invalid, kind) => {
  const { client, transport } = dependencies();

  await expect(
    client.uploadCapture({
      ...invalid,
      fileName: 'capture.jpg',
      idempotencyKey: replayId,
      privateFilePath: 'file:///private/capture.jpg',
      scope,
    }),
  ).rejects.toMatchObject({ kind });
  expect(transport.request).not.toHaveBeenCalled();
});

it('rejects a missing or changed private file before requesting a ticket', async () => {
  const { client, readFile, transport } = dependencies();
  readFile.mockResolvedValueOnce({ byteSize: 2048, exists: true });

  await expect(
    client.uploadCapture({
      byteSize: 4096,
      fileName: 'capture.jpg',
      idempotencyKey: replayId,
      mime: 'image/jpeg',
      privateFilePath: 'file:///private/capture.jpg',
      scope,
    }),
  ).rejects.toMatchObject({ kind: 'invalid_file' });
  expect(transport.request).not.toHaveBeenCalled();
});

it('keeps an interrupted direct upload distinguishable and disposes the signed-ticket lease', async () => {
  const { client, directUpload, lease } = dependencies();
  directUpload.mockRejectedValueOnce(new Error('native connection reset'));

  await expect(
    client.uploadCapture({
      byteSize: 4096,
      fileName: 'capture.jpg',
      idempotencyKey: replayId,
      mime: 'image/jpeg',
      privateFilePath: 'file:///private/capture.jpg',
      scope,
    }),
  ).rejects.toMatchObject({ kind: 'upload_interrupted' });
  expect(lease.dispose).toHaveBeenCalledTimes(1);
});

it('uploads an invoice through its deterministic tenant-scoped replay key', async () => {
  const response = successfulTicket({ bucket: 'invoices', key: invoiceKey });
  const { client, directUpload, transport } = dependencies(response);

  await expect(
    client.uploadInvoice({
      byteSize: 4096,
      fileName: 'invoice.pdf',
      idempotencyKey: invoiceReplayId,
      mime: 'application/pdf',
      privateFilePath: 'file:///private/invoice.pdf',
      scope,
    }),
  ).resolves.toEqual({ bucket: 'invoices', key: invoiceKey });
  expect(transport.request).toHaveBeenCalledWith(
    '/api/mobile/uploads/sign',
    expect.objectContaining({
      body: JSON.stringify({
        byte_size: 4096,
        file_name: 'invoice.pdf',
        mime: 'application/pdf',
        resource: 'invoice',
      }),
      idempotencyKey: invoiceReplayId,
    }),
  );
  expect(directUpload).toHaveBeenCalledWith(
    expect.objectContaining({
      mime: 'application/pdf',
      replayId: invoiceReplayId,
      ticket: { bucket: 'invoices', key: invoiceKey, token: 'signed-token' },
    }),
  );
});

it('disposes the short signing lease before allowing a slow valid binary upload', async () => {
  jest.useFakeTimers();
  const { client, directUpload, lease } = dependencies(undefined, 60_000);
  let finishUpload: (() => void) | undefined;
  directUpload.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finishUpload = resolve)),
  );

  const pending = client.uploadCapture({
    byteSize: 4096,
    fileName: 'capture.jpg',
    idempotencyKey: replayId,
    mime: 'image/jpeg',
    privateFilePath: 'file:///private/capture.jpg',
    scope,
  });
  await jest.advanceTimersByTimeAsync(0);
  expect(lease.dispose).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(20_000);
  finishUpload?.();
  await expect(pending).resolves.toEqual({ bucket: 'org-uploads', key });
  jest.useRealTimers();
});

it('aborts an interrupted binary upload on its independent upload timeout', async () => {
  jest.useFakeTimers();
  const { client, directUpload } = dependencies(undefined, 1_000);
  directUpload.mockImplementationOnce(
    ({ signal }) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('native aborted')), {
          once: true,
        });
      }),
  );
  const pending = client.uploadCapture({
    byteSize: 4096,
    fileName: 'capture.jpg',
    idempotencyKey: replayId,
    mime: 'image/jpeg',
    privateFilePath: 'file:///private/capture.jpg',
    scope,
  });
  const rejection = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
  await jest.advanceTimersByTimeAsync(1_000);
  await rejection;
  jest.useRealTimers();
});

it('uses Expo FileSystem binary upload against only the configured Supabase storage origin', async () => {
  const upload = jest.fn().mockResolvedValue({ body: '{}', headers: {}, status: 200 });
  const file = { exists: true, size: 4096, upload };
  const direct = createExpoDirectUploader({
    createFile: jest.fn(() => file),
    supabaseUrl: 'https://project.supabase.co',
  });
  const signal = new AbortController().signal;

  await direct({
    mime: 'image/jpeg',
    privateFilePath: 'file:///private/capture.jpg',
    replayId,
    signal,
    ticket: { bucket: 'org-uploads', key, token: 'signed token' },
  });

  expect(upload).toHaveBeenCalledWith(
    `https://project.supabase.co/storage/v1/object/upload/sign/org-uploads/${key}?token=signed+token`,
    {
      headers: {
        'cache-control': 'max-age=3600',
        'content-type': 'image/jpeg',
        'x-upsert': 'false',
      },
      httpMethod: 'PUT',
      mimeType: 'image/jpeg',
      sessionType: 'foreground',
      signal,
    },
  );
});

it('fails a non-successful native storage response without exposing its body', async () => {
  const upload = jest.fn().mockResolvedValue({
    body: 'private provider detail',
    headers: {},
    status: 403,
  });
  const direct = createExpoDirectUploader({
    createFile: jest.fn(() => ({ exists: true, size: 4096, upload })),
    supabaseUrl: 'https://project.supabase.co',
  });

  await expect(
    direct({
      mime: 'image/jpeg',
      privateFilePath: 'file:///private/capture.jpg',
      replayId,
      ticket: { bucket: 'org-uploads', key, token: 'signed-token' },
    }),
  ).rejects.toMatchObject({ kind: 'storage', status: 403 });
});

it('treats Storage conflict as an idempotent replay of the same deterministic key', async () => {
  const upload = jest.fn().mockResolvedValue({ body: '', headers: {}, status: 409 });
  const direct = createExpoDirectUploader({
    createFile: jest.fn(() => ({ exists: true, size: 4096, upload })),
    supabaseUrl: 'https://project.supabase.co',
  });

  await expect(
    direct({
      mime: 'image/jpeg',
      privateFilePath: 'file:///private/capture.jpg',
      replayId,
      ticket: { bucket: 'org-uploads', key, token: 'signed-token' },
    }),
  ).resolves.toBeUndefined();
});

it('rejects Storage conflict when the ticket is not a deterministic replay key', async () => {
  const upload = jest.fn().mockResolvedValue({ body: '', headers: {}, status: 409 });
  const direct = createExpoDirectUploader({
    createFile: jest.fn(() => ({ exists: true, size: 4096, upload })),
    supabaseUrl: 'https://project.supabase.co',
  });

  await expect(
    direct({
      mime: 'image/jpeg',
      privateFilePath: 'file:///private/capture.jpg',
      replayId,
      ticket: {
        bucket: 'org-uploads',
        key: `${organizationId}/${userId}/scans/${'a'.repeat(64)}.jpg`,
        token: 'signed-token',
      },
    }),
  ).rejects.toMatchObject({ kind: 'storage', status: 409 });
});
