// @vitest-environment node
// The route reads multipart formData; under jsdom, a jsdom-realm File fails
// undici's webidl File check inside req.formData() (cross-realm mismatch). Node
// env keeps File/FormData/Request all on undici, so formData() resolves.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

// ── module mocks ───────────────────────────────────────────────────────────

vi.mock('@/lib/ai-credit/gate', () => ({
  // These suites exercise route behavior, not billing. The gate has its own
  // tests (lib/ai-credit); here it always allows so a mocked Supabase client
  // without .rpc doesn't fail every case for the wrong reason.
  assertAiCredit: vi.fn().mockResolvedValue(null),
  hasAiCredit: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn().mockResolvedValue({
    userId: 'u-1',
    organizationId: 'org-1',
    vertical: 'grocery_store',
  }),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { ai: {} },
}));

const extractInvoiceMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    vendor_name: 'Acme Corp',
    invoice_date: '2026-06-12',
    invoice_number: null,
    total_amount: 10,
    currency: 'USD',
    lines: [],
  }),
);

vi.mock('@/lib/claude/invoice-extraction', () => ({
  extractInvoice: extractInvoiceMock,
}));

vi.mock('@/lib/claude/client', () => ({
  PRIMARY_MODEL: 'claude-sonnet-4-6',
  VISION_MODEL: 'claude-sonnet-4-6',
}));

vi.mock('@/lib/images/heic', () => ({
  isHeic: vi.fn().mockReturnValue(false),
  heicToJpeg: vi.fn(),
}));

// ── Supabase mock — storage always succeeds; we assert insert never happens ──
const insertMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: vi.fn(() => ({
    storage: {
      from: vi.fn(() => ({
        upload: vi.fn().mockResolvedValue({ error: null }),
        createSignedUrl: vi
          .fn()
          .mockResolvedValue({ data: { signedUrl: 'https://example.com/file' } }),
      })),
    },
    from: vi.fn(() => ({ insert: insertMock })),
  })),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    from: vi.fn(() => ({ insert: insertMock })),
  }),
}));

import { POST } from '../route';

// Set required env var
process.env.ANTHROPIC_API_KEY = 'test-key';

function makeMultipartRequest(
  filename: string,
  mimeType: string,
  content = 'file-bytes',
): NextRequest {
  const form = new FormData();
  form.append('file', new File([content], filename, { type: mimeType }));
  return new Request('http://test/api/invoices/extract', {
    method: 'POST',
    body: form,
  }) as unknown as NextRequest;
}

beforeEach(() => {
  insertMock.mockReset();
  extractInvoiceMock.mockResolvedValue({
    vendor_name: 'Acme Corp',
    invoice_date: '2026-06-12',
    invoice_number: null,
    total_amount: 10,
    currency: 'USD',
    lines: [],
  });
});

describe('POST /api/invoices/extract', () => {
  it('returns 200 with extracted data and file_url/file_path', async () => {
    const res = await POST(makeMultipartRequest('inv.pdf', 'application/pdf'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      data: {
        extracted: { vendor_name: string; total_amount: number; lines: unknown[] };
        file_url: string;
        file_path: string;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.extracted.vendor_name).toBe('Acme Corp');
    expect(body.data.extracted.total_amount).toBe(10);
    expect(body.data.extracted.lines).toEqual([]);
    expect(body.data.file_url).toMatch(/^https:\/\//);
    expect(typeof body.data.file_path).toBe('string');
  });

  it('NEVER calls invoices.insert on a successful extract', async () => {
    await POST(makeMultipartRequest('inv.pdf', 'application/pdf'));
    // The extract route must never write to the invoices table.
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('returns 415 for an unsupported MIME type', async () => {
    const res = await POST(
      makeMultipartRequest(
        'doc.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    );
    expect(res.status).toBe(415);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(false);
  });

  it('returns 413 and tells the client to use the direct path when sent inline over the body limit', async () => {
    // A file this size can no longer travel inline — Vercel kills the body at the
    // edge around 4.5 MB. The client uploads it straight to Storage instead; a
    // request that still arrives inline gets a directive, not a dead end.
    const huge = 'x'.repeat(16 * 1024 * 1024);
    const form = new FormData();
    form.append('file', new File([huge], 'big.pdf', { type: 'application/pdf' }));
    const req = new Request('http://test/api/invoices/extract', {
      method: 'POST',
      body: form,
    }) as unknown as NextRequest;
    const res = await POST(req);
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('use_direct_upload');
  });

  it('returns 422 when no file is attached', async () => {
    // 422 (was 400) — every upload route now answers a missing file the same way,
    // via the shared resolver.
    const form = new FormData();
    const req = new Request('http://test/api/invoices/extract', {
      method: 'POST',
      body: form,
    }) as unknown as NextRequest;
    const res = await POST(req);
    expect(res.status).toBe(422);
  });

  it('returns 502 on OCR failure and NEVER inserts a row', async () => {
    extractInvoiceMock.mockRejectedValueOnce(new Error('Claude timed out'));
    const res = await POST(makeMultipartRequest('inv.pdf', 'application/pdf'));
    expect(res.status).toBe(502);
    expect(insertMock).not.toHaveBeenCalled();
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

    const res = await POST(makeMultipartRequest('inv.pdf', 'application/pdf'));

    expect(res.status).toBe(402);
    expect(extractInvoiceMock).not.toHaveBeenCalled();
  });
});
