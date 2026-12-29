vi.mock('@/lib/room-qr/grant-state', () => ({
  isGuestGrantActive: vi.fn().mockResolvedValue(true),
}));
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { storeInvoiceFileMock, extractInvoiceMock, loggerErrorMock } = vi.hoisted(() => ({
  storeInvoiceFileMock: vi.fn(),
  extractInvoiceMock: vi.fn(),
  loggerErrorMock: vi.fn(),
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
vi.mock('@/lib/claude/invoice-extraction', () => ({ extractInvoice: extractInvoiceMock }));
vi.mock('@/lib/claude/client', () => ({ VISION_MODEL: 'claude-vision-test' }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({}) }));
vi.mock('@/lib/invoices/store-file', () => ({ storeInvoiceFile: storeInvoiceFileMock }));
vi.mock('@/lib/logger', () => ({
  logger: { error: loggerErrorMock, warn: vi.fn(), info: vi.fn() },
}));

import { signGuestGrant } from '@/lib/room-qr/grant';
import { GRANT_COOKIE } from '@/lib/room-qr/guest-auth';
import { POST } from '../route';
import { InvoiceReviewRequired } from '@/lib/invoices/invoice-document';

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
    new File([Buffer.from([0x25, 0x50, 0x44, 0x46])], 'inv.pdf', { type: 'application/pdf' }),
  );
  return new Request('https://x/api/room-qr/invoice-extract', {
    method: 'POST',
    headers: withGrant ? { cookie: `${GRANT_COOKIE}=${grant}` } : {},
    body: fd,
  }) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  storeInvoiceFileMock.mockResolvedValue({ path: 'org/org-A/1-x-inv.pdf', signedUrl: null });
  extractInvoiceMock.mockResolvedValue({ lines: [{ description: 'Gloves', quantity: 2 }] });
});

describe('POST /api/room-qr/invoice-extract', () => {
  it('returns a review error instead of inventing a quantity for unsupported extraction', async () => {
    extractInvoiceMock.mockRejectedValueOnce(new InvoiceReviewRequired());
    const res = await POST(req(true));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: { code: 'invoice_review_required' },
    });
  });
  it('rejects with no grant and never stores', async () => {
    const res = await POST(req(false));
    expect(res.status).toBe(401);
    expect(storeInvoiceFileMock).not.toHaveBeenCalled();
  });

  it('persists the guest invoice file to the invoices bucket before returning items', async () => {
    const res = await POST(req(true));
    expect(res.status).toBe(200);
    expect(storeInvoiceFileMock).toHaveBeenCalledTimes(1);
    const [, args] = storeInvoiceFileMock.mock.calls[0]!;
    expect(args).toMatchObject({ orgId: 'org-A', mime: 'application/pdf', fileName: 'inv.pdf' });
    expect(Buffer.isBuffer(args.buffer)).toBe(true);
  });

  it('is best-effort: a storage failure is logged but does not break the guest flow', async () => {
    storeInvoiceFileMock.mockRejectedValue(new Error('bucket down'));
    const res = await POST(req(true));
    expect(res.status).toBe(200);
    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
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
    extractInvoiceMock.mockClear();

    const res = await POST(req(true));

    expect(res.status).toBe(402);
    expect(extractInvoiceMock).not.toHaveBeenCalled();
  });
});
