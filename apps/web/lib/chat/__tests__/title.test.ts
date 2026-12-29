import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const meterMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai-credit/record', () => ({ meterAiUsage: meterMock }));

// tier-models (imported by title.ts for OPENAI_FAST) pulls the Anthropic SDK via
// claude/client; stub the constants so the real tier-models module loads without it.
vi.mock('@/lib/claude/client', () => ({
  FAST_MODEL: 'anthropic-fast',
  PRIMARY_MODEL: 'anthropic-primary',
  ESCALATION_MODEL: 'anthropic-escalation',
  getAnthropic: vi.fn(),
}));

const createOpenAIMock = vi.hoisted(() => vi.fn());
vi.mock('../openai-stream', () => ({ createStreamingOpenAI: createOpenAIMock }));

import { sanitizeTitle, generateThreadTitle } from '../title';

describe('sanitizeTitle', () => {
  it('strips wrapping quotes and trailing punctuation', () => {
    expect(sanitizeTitle('"Restock Gloves This Week."')).toBe('Restock Gloves This Week');
    expect(sanitizeTitle("'Find Cheaper Vendors'")).toBe('Find Cheaper Vendors');
    expect(sanitizeTitle('Low Stock Review…')).toBe('Low Stock Review');
  });

  it('collapses whitespace', () => {
    expect(sanitizeTitle('  Reorder   plan  for   masks ')).toBe('Reorder plan for masks');
  });

  it('truncates overly long titles with an ellipsis', () => {
    const long = 'A '.repeat(60).trim();
    const out = sanitizeTitle(long);
    expect(out.length).toBeLessThanOrEqual(61);
    expect(out.endsWith('…')).toBe(true);
  });

  it('returns an empty string for empty-ish input', () => {
    expect(sanitizeTitle('   ')).toBe('');
    expect(sanitizeTitle('""')).toBe('');
  });
});

describe('generateThreadTitle — OpenAI fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // No Anthropic key → skip the primary path and exercise the OpenAI fallback.
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', 'test-openai');
    // OPENAI_FAST is resolved at tier-models import time; unset here, it is the
    // default 'gpt-4o-mini' — which is exactly the point (the title fallback must
    // use the cheap model, not the balanced gpt-4o the code used to hardcode).
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses the cheap OpenAI model and meters it, not the balanced gpt-4o', async () => {
    createOpenAIMock.mockReturnValue({
      streamMessage: () => ({
        onText: vi.fn(),
        finalMessage: () =>
          Promise.resolve({
            content: [{ type: 'text', text: 'Restock Gloves' }],
            model: 'gpt-4o-mini',
            usage: { input_tokens: 10, output_tokens: 5 },
            stop_reason: 'end_turn' as const,
            provider: 'openai' as const,
          }),
      }),
    });

    const title = await generateThreadTitle('need gloves', 'Ordered 2 boxes.', { orgId: 'org-1' });

    expect(title).toBe('Restock Gloves');
    // The fallback client is constructed with the fast model, not gpt-4o.
    expect(createOpenAIMock).toHaveBeenCalledWith({ apiKey: 'test-openai', model: 'gpt-4o-mini' });
    // And the draw-down is recorded against that model / provider / kind.
    expect(meterMock).toHaveBeenCalledWith(
      { orgId: 'org-1' },
      'gpt-4o-mini',
      'chat',
      { input_tokens: 10, output_tokens: 5 },
      { provider: 'openai' },
    );
  });
});
