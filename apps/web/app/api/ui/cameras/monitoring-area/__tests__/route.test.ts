import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getSessionMock, fromMock, auditMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  fromMock: vi.fn(),
  auditMock: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: getSessionMock }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ from: fromMock }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/audit/log', () => ({ audit: auditMock }));

import { PUT } from '../route';

const CAMERA_ID = '11111111-1111-4111-8111-111111111111';
const AREA = { x: 0.1, y: 0.2, width: 0.6, height: 0.5 };

function request(body: unknown, origin?: string) {
  return new Request('http://test/api/ui/cameras/monitoring-area', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      host: 'test',
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify(body),
  });
}

function readChain(result: unknown) {
  const chain: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ['select', 'eq', 'order', 'limit']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.maybeSingle = vi.fn(() => Promise.resolve(result));
  return chain;
}

function writeChain(result: unknown) {
  const chain: Record<string, ReturnType<typeof vi.fn>> = {};
  for (const method of ['insert', 'update', 'eq', 'select']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.single = vi.fn(() => Promise.resolve(result));
  return chain;
}

beforeEach(() => {
  getSessionMock.mockReset();
  fromMock.mockReset();
  auditMock.mockReset();
  getSessionMock.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  auditMock.mockResolvedValue(undefined);
});

describe('PUT /api/ui/cameras/monitoring-area', () => {
  it('rejects cross-origin and non-admin writes', async () => {
    expect(
      (await PUT(request({ camera_id: CAMERA_ID, bounding_box: AREA }, 'https://evil.test')))
        .status,
    ).toBe(403);
    getSessionMock.mockResolvedValue({ userId: 'staff-1', organizationId: 'org-1', role: 'staff' });
    expect((await PUT(request({ camera_id: CAMERA_ID, bounding_box: AREA }))).status).toBe(403);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('rejects a tiny or out-of-bounds selection', async () => {
    const response = await PUT(
      request({ camera_id: CAMERA_ID, bounding_box: { x: 0, y: 0, width: 0.01, height: 2 } }),
    );
    expect(response.status).toBe(422);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('rejects a whole-frame selection — the retired silent default, not a drawn area', async () => {
    // PM-450: {0,0,1,1} is what the old Helper hard-coded for every camera. A
    // full-frame watch drops the motion gate to its noisiest setting; no client
    // may write it again.
    const wholeFrame = await PUT(
      request({ camera_id: CAMERA_ID, bounding_box: { x: 0, y: 0, width: 1, height: 1 } }),
    );
    expect(wholeFrame.status).toBe(422);
    // The refine's copy reaches the caller — "Validation failed" tells the
    // person nothing about the fix.
    await expect(wholeFrame.json()).resolves.toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/just the shelf/i) },
    });

    const nearlyWholeFrame = await PUT(
      request({
        camera_id: CAMERA_ID,
        bounding_box: { x: 0.01, y: 0.02, width: 0.96, height: 0.95 },
      }),
    );
    expect(nearlyWholeFrame.status).toBe(422);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('accepts a full-width shelf that is shallow — whole-frame means BOTH dimensions', async () => {
    // A wide, low shelf spanning the picture horizontally is a legitimate
    // drawn area; only large-in-both-dimensions is the retired default.
    const camera = readChain({ data: { id: CAMERA_ID }, error: null });
    const noExistingZone = readChain({ data: null, error: null });
    const wideShelf = { x: 0.02, y: 0.3, width: 0.96, height: 0.4 };
    const insert = writeChain({ data: { id: 'zone-1', bounding_box: wideShelf }, error: null });
    fromMock
      .mockReturnValueOnce(camera)
      .mockReturnValueOnce(noExistingZone)
      .mockReturnValueOnce(insert);

    const response = await PUT(request({ camera_id: CAMERA_ID, bounding_box: wideShelf }));

    expect(response.status).toBe(200);
  });

  it('rejects an oversized request before reading camera data', async () => {
    const response = await PUT(
      request({ camera_id: CAMERA_ID, bounding_box: AREA, padding: 'x'.repeat(9_000) }),
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'payload_too_large' },
    });
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('creates one org-scoped Inventory area for a new camera selection', async () => {
    const camera = readChain({ data: { id: CAMERA_ID }, error: null });
    const noExistingZone = readChain({ data: null, error: null });
    const insert = writeChain({ data: { id: 'zone-1', bounding_box: AREA }, error: null });
    fromMock
      .mockReturnValueOnce(camera)
      .mockReturnValueOnce(noExistingZone)
      .mockReturnValueOnce(insert);

    const response = await PUT(request({ camera_id: CAMERA_ID, bounding_box: AREA }));

    expect(response.status).toBe(200);
    expect(insert.insert).toHaveBeenCalledWith({
      camera_id: CAMERA_ID,
      organization_id: 'org-1',
      label: 'Inventory area',
      bounding_box: AREA,
    });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' }),
      'zone_added',
      expect.objectContaining({ target_id: 'zone-1' }),
    );
  });

  it('updates the existing reserved area without creating duplicates', async () => {
    const camera = readChain({ data: { id: CAMERA_ID }, error: null });
    const existingZone = readChain({ data: { id: 'zone-1' }, error: null });
    const update = writeChain({ data: { id: 'zone-1', bounding_box: AREA }, error: null });
    fromMock
      .mockReturnValueOnce(camera)
      .mockReturnValueOnce(existingZone)
      .mockReturnValueOnce(update);

    const response = await PUT(request({ camera_id: CAMERA_ID, bounding_box: AREA }));

    expect(response.status).toBe(200);
    expect(update.update).toHaveBeenCalledWith({ bounding_box: AREA });
    expect(update.eq).toHaveBeenCalledWith('organization_id', 'org-1');
    expect(auditMock).not.toHaveBeenCalled();
  });
});
