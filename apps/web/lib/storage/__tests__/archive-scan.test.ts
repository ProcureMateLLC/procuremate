// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { archiveScanImage, archiveGuestScanImage } from '../archive-scan';

const { uploadMock, fromMock, rpcMock, loggerErrorMock, loggerWarnMock } = vi.hoisted(() => ({
  uploadMock: vi.fn(),
  fromMock: vi.fn(),
  rpcMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  loggerWarnMock: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: loggerErrorMock, warn: loggerWarnMock, info: vi.fn() },
}));

// Minimal Supabase-shaped stub: storage.from(bucket).upload(...) + rpc(...).
function makeClient() {
  return { storage: { from: fromMock }, rpc: rpcMock } as never;
}

const BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]); // >0 bytes

beforeEach(() => {
  vi.clearAllMocks();
  uploadMock.mockResolvedValue({ data: { path: 'k' }, error: null });
  fromMock.mockReturnValue({ upload: uploadMock });
  rpcMock.mockResolvedValue({ data: 'scan-row-1', error: null });
});

describe('archiveScanImage', () => {
  it('uploads under {org}/{user}/scans/<sha256>.<ext> with upsert, then records the row', async () => {
    const res = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'image_upload',
    });

    expect(res).not.toBeNull();
    expect(res!.key).toMatch(/^org1\/u1\/scans\/[0-9a-f]{64}\.jpg$/);
    expect(fromMock).toHaveBeenCalledWith('org-uploads');
    const [key, bytes, opts] = uploadMock.mock.calls[0]!;
    expect(key).toBe(res!.key);
    expect(Buffer.isBuffer(bytes)).toBe(true);
    // upsert:true so re-archiving the same image is an idempotent no-op.
    expect(opts).toMatchObject({ contentType: 'image/jpeg', upsert: true });
    expect(rpcMock).toHaveBeenCalledWith('record_scan_upload', {
      p_storage_key: res!.key,
      p_source: 'image_upload',
      p_mime: 'image/jpeg',
      p_byte_size: BYTES.byteLength,
    });
  });

  it('is deterministic: identical bytes produce the same key (content-hash dedup)', async () => {
    const a = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'image_upload',
    });
    const b = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: Buffer.from(BYTES),
      mime: 'image/jpeg',
      source: 'image_upload',
    });
    expect(a!.key).toBe(b!.key);
  });

  it('maps a disallowed mime (gif) to a stored jpeg, keeps png', async () => {
    const gif = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: BYTES,
      mime: 'image/gif',
      source: 'image_upload',
    });
    expect(gif!.key).toMatch(/\.jpg$/);
    const png = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: BYTES,
      mime: 'image/png',
      source: 'image_upload',
    });
    expect(png!.key).toMatch(/\.png$/);
  });

  it('returns null and does not upload on an empty image', async () => {
    const res = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: Buffer.alloc(0),
      mime: 'image/jpeg',
      source: 'image_upload',
    });
    expect(res).toBeNull();
    expect(uploadMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
  });

  it('returns null and does not upload when over the 8 MB bucket cap', async () => {
    const big = Buffer.alloc(8 * 1024 * 1024 + 1);
    const res = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: big,
      mime: 'image/jpeg',
      source: 'image_upload',
    });
    expect(res).toBeNull();
    expect(uploadMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
  });

  it('returns null + logs (never throws) when the storage upload fails, and skips recording', async () => {
    uploadMock.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const res = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'image_upload',
    });
    expect(res).toBeNull();
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('still returns the key (image stored) but logs when recording the row fails', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: 'rls' } });
    const res = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'image_upload',
    });
    expect(res).not.toBeNull();
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
  });

  it('never throws even if the client blows up', async () => {
    fromMock.mockImplementation(() => {
      throw new Error('kaboom');
    });
    const res = await archiveScanImage(makeClient(), {
      orgId: 'org1',
      userId: 'u1',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'image_upload',
    });
    expect(res).toBeNull();
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
  });
});

describe('archiveGuestScanImage', () => {
  it('uploads under {org}/guest/scans/<sha256> (no user segment) via the service-role client', async () => {
    const res = await archiveGuestScanImage(makeClient(), {
      orgId: 'org1',
      roomId: 'room9',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'room_qr_photo',
    });

    expect(res).not.toBeNull();
    // Second path segment is the literal `guest` (no auth.uid()), first is the org
    // so org_uploads_read (org-scoped) still lets admins read it back.
    expect(res!.key).toMatch(/^org1\/guest\/scans\/[0-9a-f]{64}\.jpg$/);
    expect(fromMock).toHaveBeenCalledWith('org-uploads');
    const [, , opts] = uploadMock.mock.calls[0]!;
    expect(opts).toMatchObject({ contentType: 'image/jpeg', upsert: true });
  });

  it('indexes via record_guest_scan_upload with the org passed explicitly + null user', async () => {
    const res = await archiveGuestScanImage(makeClient(), {
      orgId: 'org1',
      roomId: 'room9',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'room_qr_photo',
    });
    expect(rpcMock).toHaveBeenCalledWith('record_guest_scan_upload', {
      p_org: 'org1',
      p_storage_key: res!.key,
      p_source: 'room_qr_photo',
      p_mime: 'image/jpeg',
      p_byte_size: BYTES.byteLength,
    });
  });

  it('is content-hash deduped and shares the key with the authed path (same bytes/user-slot aside)', async () => {
    const a = await archiveGuestScanImage(makeClient(), {
      orgId: 'org1',
      roomId: 'room9',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'room_qr_photo',
    });
    const b = await archiveGuestScanImage(makeClient(), {
      orgId: 'org1',
      roomId: 'other-room',
      bytes: Buffer.from(BYTES),
      mime: 'image/jpeg',
      source: 'room_qr_photo',
    });
    // Same org + same bytes → same key regardless of which room the guest used.
    expect(a!.key).toBe(b!.key);
  });

  it('returns null + logs (never throws) when the guest upload fails, and skips recording', async () => {
    uploadMock.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const res = await archiveGuestScanImage(makeClient(), {
      orgId: 'org1',
      roomId: 'room9',
      bytes: BYTES,
      mime: 'image/jpeg',
      source: 'room_qr_photo',
    });
    expect(res).toBeNull();
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
