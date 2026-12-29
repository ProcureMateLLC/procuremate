// @vitest-environment node
// Multipart formData requires the Node environment so File/FormData/Request
// all live on undici — avoids cross-realm mismatches in jsdom.
import { describe, expect, it, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Module mocks — must be declared before any imports of the modules under test
// ---------------------------------------------------------------------------

const uploadMock = vi.fn();
const signedMock = vi.fn();

vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn(() =>
    Promise.resolve({ userId: 'u1', organizationId: 'org1', vertical: 'food_bank' }),
  ),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() =>
    Promise.resolve({
      storage: { from: () => ({ upload: uploadMock, createSignedUrl: signedMock }) },
    }),
  ),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(() => Promise.resolve(null)),
  rateLimiters: { standard: {} },
}));

// heic-convert is a native addon and doesn't need to run in unit tests.
vi.mock('@/lib/images/heic', () => ({
  isHeic: vi.fn(() => false),
  heicToJpeg: vi.fn((buf: Buffer) => Promise.resolve(buf)),
}));

import { POST } from '../route';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function req(file: File): Request {
  const fd = new FormData();
  fd.append('file', file);
  return new Request('http://t/api/chat/attachments', { method: 'POST', body: fd });
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  uploadMock.mockReset().mockResolvedValue({ data: { path: 'org/org1/x.png' }, error: null });
  signedMock.mockReset().mockResolvedValue({ data: { signedUrl: 'https://s/x' }, error: null });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('POST /api/chat/attachments', () => {
  it('rejects unsupported mime with 422', async () => {
    const res = await POST(req(new File(['x'], 'a.txt', { type: 'text/plain' })) as never);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(false);
  });

  it('rejects oversize and empty multipart files before storing anything', async () => {
    const oversized = new File([new Uint8Array(4 * 1024 * 1024 + 1)], 'large.pdf', {
      type: 'application/pdf',
    });
    expect((await POST(req(oversized) as never)).status).toBe(413);
    expect(
      (await POST(req(new File([], 'empty.pdf', { type: 'application/pdf' })) as never)).status,
    ).toBe(422);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('rejects a direct storage reference belonging to another organization', async () => {
    const request = new Request('http://t/api/chat/attachments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upload_key: 'org/other/file.pdf' }),
    });
    expect((await POST(request as never)).status).toBe(404);
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('stores a valid image and returns a reference (no invoice row touched)', async () => {
    const res = await POST(req(new File(['x'], 'a.png', { type: 'image/png' })) as never);
    const body = (await res.json()) as {
      ok: boolean;
      data: { attachment: { mime: string; name: string } };
    };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.attachment).toMatchObject({ mime: 'image/png', name: 'a.png' });
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });
});
