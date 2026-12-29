vi.mock('@/lib/room-qr/grant-state', () => ({
  isGuestGrantActive: vi.fn().mockResolvedValue(true),
}));
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { archiveGuestScanImageMock, createMock } = vi.hoisted(() => ({
  archiveGuestScanImageMock: vi.fn(),
  createMock: vi.fn(),
}));

vi.mock('@/lib/ai-credit/gate', () => ({
  // These suites exercise route behavior, not billing. The gate has its own
  // tests (lib/ai-credit); here it always allows so a mocked Supabase client
  // without .rpc doesn't fail every case for the wrong reason.
  assertAiCredit: vi.fn().mockResolvedValue(null),
  hasAiCredit: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: () => null }));
vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { ai: {} },
  checkRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/claude/client', () => ({
  getAnthropic: () => ({ messages: { create: createMock } }),
  VISION_MODEL: 'claude-vision-test',
}));
vi.mock('@/lib/claude/prompts', () => ({ buildPhotoParsePrompt: () => 'prompt' }));
vi.mock('@/lib/claude/parse-items-json', () => ({ parseItemsJson: () => ({ items: [] }) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/storage/archive-scan', () => ({ archiveGuestScanImage: archiveGuestScanImageMock }));

import { signGuestGrant } from '@/lib/room-qr/grant';
import { GRANT_COOKIE } from '@/lib/room-qr/guest-auth';
import { POST } from '../route';

const grant = signGuestGrant({
  tokenHash: 'a'.repeat(64),
  roomId: 'room-A',
  orgId: 'org-A',
  vertical: 'food_bank',
  name: 'Jamie',
});

function req(withGrant: boolean) {
  const fd = new FormData();
  fd.append(
    'file',
    new File([Buffer.from([0xff, 0xd8, 0xff, 0xe0])], 'shelf.jpg', { type: 'image/jpeg' }),
  );
  return new Request('https://x/api/room-qr/photo-parse', {
    method: 'POST',
    headers: withGrant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {},
    body: fd,
  }) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  createMock.mockResolvedValue({ content: [{ type: 'text', text: '{"items":[]}' }], usage: {} });
  archiveGuestScanImageMock.mockResolvedValue({ key: 'org-A/guest/scans/deadbeef.jpg' });
});

describe('POST /api/room-qr/photo-parse', () => {
  it('rejects with no grant and never archives', async () => {
    const res = await POST(req(false));
    expect(res.status).toBe(401);
    expect(archiveGuestScanImageMock).not.toHaveBeenCalled();
  });

  it('persists the guest upload to the org-uploads seam in the same request', async () => {
    const res = await POST(req(true));
    expect(res.status).toBe(200);
    expect(archiveGuestScanImageMock).toHaveBeenCalledTimes(1);
    const [, args] = archiveGuestScanImageMock.mock.calls[0]!;
    expect(args).toMatchObject({
      orgId: 'org-A',
      roomId: 'room-A',
      mime: 'image/jpeg',
      source: 'room_qr_photo',
    });
    expect(Buffer.isBuffer(args.bytes)).toBe(true);
  });

  it('still returns the parsed items even if archival returns null (non-fatal)', async () => {
    archiveGuestScanImageMock.mockResolvedValue(null);
    const res = await POST(req(true));
    expect(res.status).toBe(200);
    expect(archiveGuestScanImageMock).toHaveBeenCalledTimes(1);
  });
});

describe('AI credit gate', () => {
  it('refuses with 402 and never calls the model when credit is exhausted', async () => {
    // Mutation-proven gap: deleting assertAiCredit from this route used to ship
    // green. Asserting the LLM mock was NOT called is the load-bearing half —
    // it catches a refactor that moves the gate BELOW the paid call.
    const { assertAiCredit } = await import('@/lib/ai-credit/gate');
    vi.mocked(assertAiCredit).mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: { code: 'ai_credit_exhausted' } }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      }),
    );
    // Earlier cases in this file already exercised the model; only this call
    // window matters.
    createMock.mockClear();

    const res = await POST(req(true));

    expect(res.status).toBe(402);
    expect(createMock).not.toHaveBeenCalled();
  });
});
