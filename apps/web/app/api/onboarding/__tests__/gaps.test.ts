import { describe, it, expect, vi, beforeEach } from 'vitest';

const sessionMock = vi.fn<() => Promise<unknown>>();
vi.mock('@/lib/auth/session', () => ({ getSession: () => sessionMock() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));

let orgRow: { vertical: string | null; vertical_subtype: string | null } | null = null;
let capturedRows: { display_name: string }[] = [];

vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      from: (table: string) => {
        if (table === 'organizations') {
          return {
            select: () => ({
              eq: () => ({ maybeSingle: () => Promise.resolve({ data: orgRow, error: null }) }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              is: () => Promise.resolve({ data: capturedRows, error: null }),
            }),
          }),
        };
      },
    }),
}));

const hasAiCredit = vi.hoisted(() => vi.fn(() => Promise.resolve(true)));
vi.mock('@/lib/ai-credit/gate', () => ({ hasAiCredit }));

const recordAiUsage = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('@/lib/ai-credit/record', () => ({ recordAiUsage }));

const createMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/claude/client', () => ({
  getAnthropic: () => ({ messages: { create: createMock } }),
  FAST_MODEL: 'claude-haiku-test',
}));

import { GET } from '../gaps/route';

/** Builds a fake Anthropic messages.create() response carrying the given
 *  suggested item names, mirroring the shape parseItemsJson expects. */
function aiResponse(names: string[]) {
  return {
    model: 'claude-haiku-test',
    usage: { input_tokens: 10, output_tokens: 10 },
    content: [
      {
        type: 'text',
        text: JSON.stringify({ items: names.map((name) => ({ name })) }),
      },
    ],
  };
}

function getGaps({
  subtype,
  vertical,
  items,
}: {
  subtype: string;
  vertical: string;
  items: string[];
}) {
  orgRow = { vertical, vertical_subtype: subtype };
  capturedRows = items.map((name) => ({ display_name: name }));
  return GET();
}

beforeEach(() => {
  sessionMock.mockReset();
  hasAiCredit.mockReset();
  recordAiUsage.mockReset();
  createMock.mockReset();

  sessionMock.mockResolvedValue({ userId: 'u-1', organizationId: 'o-1', role: 'owner' });
  hasAiCredit.mockResolvedValue(true);
  recordAiUsage.mockResolvedValue(undefined);
});

describe('GET /api/onboarding/gaps', () => {
  it('returns library staples the org has not captured', async () => {
    const res = await getGaps({
      subtype: 'Dental practice',
      vertical: 'medical_clinic',
      items: ['Nitrile exam gloves', 'Face masks'],
    });
    const body = await res.json();
    const names = body.data.gaps.map((g: { itemName: string }) => g.itemName);
    expect(names).toContain('Dental floss');
    expect(names).not.toContain('Exam gloves');
  });

  it('does not call Claude when the library already found enough gaps', async () => {
    await getGaps({ subtype: 'Dental practice', vertical: 'medical_clinic', items: [] });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('tops up from Claude when the library found too few', async () => {
    createMock.mockResolvedValue(aiResponse(['Fluoride varnish', 'Prophy paste']));
    const res = await getGaps({
      subtype: 'Dental practice',
      vertical: 'medical_clinic',
      items: [
        'Exam gloves',
        'Face masks',
        'Patient bibs',
        'Sterilization pouches',
        'Saliva ejectors',
        'Gauze',
        'Dental floss',
      ],
    });
    const body = await res.json();
    expect(createMock).toHaveBeenCalled();
    expect(body.data.gaps.map((g: { itemName: string }) => g.itemName)).toContain(
      'Fluoride varnish',
    );
    expect(
      body.data.gaps.every((g: { source: string }) => ['library', 'ai'].includes(g.source)),
    ).toBe(true);
  });

  it('never calls Claude when the org has no AI credit left, even if the library is thin', async () => {
    hasAiCredit.mockResolvedValue(false);
    createMock.mockResolvedValue(aiResponse(['Fluoride varnish', 'Prophy paste']));
    const res = await getGaps({
      subtype: 'Dental practice',
      vertical: 'medical_clinic',
      items: [
        'Exam gloves',
        'Face masks',
        'Patient bibs',
        'Sterilization pouches',
        'Saliva ejectors',
        'Gauze',
        'Dental floss',
      ],
    });
    expect(createMock).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.data.gaps)).toBe(true);
    expect(body.data.gaps.every((g: { source: string }) => g.source === 'library')).toBe(true);
  });

  it('returns library gaps anyway when the Claude top-up fails', async () => {
    createMock.mockRejectedValue(new Error('upstream down'));
    const res = await getGaps({
      subtype: 'Dental practice',
      vertical: 'medical_clinic',
      items: ['Exam gloves', 'Face masks', 'Patient bibs', 'Sterilization pouches', 'Gauze'],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.data.gaps)).toBe(true);
  });

  it('does not suggest something the AI returned that was already captured', async () => {
    createMock.mockResolvedValue(aiResponse(['Exam gloves', 'Fluoride varnish']));
    const res = await getGaps({
      subtype: 'Dental practice',
      vertical: 'medical_clinic',
      items: [
        'Exam gloves',
        'Face masks',
        'Patient bibs',
        'Sterilization pouches',
        'Gauze',
        'Dental floss',
      ],
    });
    const body = await res.json();
    const names = body.data.gaps.map((g: { itemName: string }) => g.itemName);
    expect(names).not.toContain('Exam gloves');
  });
});
