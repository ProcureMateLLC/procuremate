import { describe, expect, it, vi, beforeEach } from 'vitest';

// Mock the Anthropic client before any imports so vi.mock hoisting works.
vi.mock('@/lib/claude/client', () => ({
  getAnthropic: vi.fn(),
  PRIMARY_MODEL: 'claude-sonnet-4-6',
  FAST_MODEL: 'claude-haiku-4-5-20251001',
}));

import { discoverVendorUniverse } from '@/lib/vendor-universe/research-agent';
import { getAnthropic } from '@/lib/claude/client';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCombinedJson(tier1: object[] = [], tier2: object[] = [], tier3: object[] = []) {
  return JSON.stringify({ tier1, tier2, tier3 });
}

function textBlock(text: string) {
  return { type: 'text', text };
}

function makeAnthropicMock(response: string) {
  const create = vi.fn().mockResolvedValue({ content: [textBlock(response)] });
  return { messages: { create } };
}

const SAMPLE_PROFILE = {
  vertical: 'homeless_shelter' as const,
  locations: ['Chicago, IL'],
  what_they_buy: ['hygiene products', 'cleaning supplies'],
  org_type: 'nonprofit',
  tax_status: '501(c)(3)',
};

// ---------------------------------------------------------------------------
// discoverVendorUniverse (integration-style, { orgId: 'org-test' }, Anthropic client mocked)
// ---------------------------------------------------------------------------

describe('discoverVendorUniverse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls Anthropic once with a combined prompt and returns all tiers', async () => {
    const combined = makeCombinedJson(
      [
        { name: 'Sysco', website: 'https://sysco.com', reason: 'National distributor' },
        { name: 'US Foods', website: 'https://usfoods.com', reason: 'National distributor' },
      ],
      [{ name: 'Gordon Food Service', website: 'https://gfs.com', reason: 'Regional' }],
      [{ name: 'Amazon Business', website: 'https://amazon.com', reason: 'Marketplace' }],
    );

    vi.mocked(getAnthropic).mockReturnValue(
      makeAnthropicMock(combined) as unknown as ReturnType<typeof getAnthropic>,
    );

    const result = await discoverVendorUniverse(SAMPLE_PROFILE, { orgId: 'org-test' });

    expect(result.tier1).toHaveLength(2);
    expect(result.tier2).toHaveLength(1);
    expect(result.tier3).toHaveLength(1);
    expect(result.searchUsed).toBe(true);
    expect(result.modelUsed).toBe('claude-sonnet-4-6');

    const { create } = vi.mocked(getAnthropic)().messages;
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('combined prompt includes all three tier instructions', async () => {
    vi.mocked(getAnthropic).mockReturnValue(
      makeAnthropicMock(makeCombinedJson()) as unknown as ReturnType<typeof getAnthropic>,
    );

    await discoverVendorUniverse(SAMPLE_PROFILE, { orgId: 'org-test' });

    const { create } = vi.mocked(getAnthropic)().messages;
    const call = vi.mocked(create).mock.calls[0];
    const prompt = (call?.[0] as { messages: { content: string }[] }).messages[0]?.content;
    expect(prompt).toContain('Tier 1');
    expect(prompt).toContain('Tier 2');
    expect(prompt).toContain('Tier 3');
    expect(prompt).toContain('Tier 2 MUST NOT repeat');
  });

  it('falls back gracefully when web search is unavailable', async () => {
    const webSearchError = new Error('web_search tool not available on this tier');
    const fallbackJson = makeCombinedJson(
      [{ name: 'Sysco', website: 'https://sysco.com', reason: 'Estimate' }],
      [],
      [],
    );

    let callCount = 0;
    const create = vi.fn().mockImplementation(() => {
      callCount++;
      if (callCount === 1) throw webSearchError;
      return Promise.resolve({ content: [textBlock(fallbackJson)] });
    });

    vi.mocked(getAnthropic).mockReturnValue({
      messages: { create },
    } as unknown as ReturnType<typeof getAnthropic>);

    const result = await discoverVendorUniverse(SAMPLE_PROFILE, { orgId: 'org-test' });

    expect(result.searchUsed).toBe(false);
    expect(result.modelUsed).toBe('claude-haiku-4-5-20251001');
    expect(result.tier1.length + result.tier2.length + result.tier3.length).toBeGreaterThan(0);
  });

  it('returns empty tiers when Claude returns no vendors', async () => {
    vi.mocked(getAnthropic).mockReturnValue(
      makeAnthropicMock(makeCombinedJson()) as unknown as ReturnType<typeof getAnthropic>,
    );

    const result = await discoverVendorUniverse(SAMPLE_PROFILE, { orgId: 'org-test' });
    expect(result.tier1).toEqual([]);
    expect(result.tier2).toEqual([]);
    expect(result.tier3).toEqual([]);
  });

  it('works with minimal profile (no org_type or tax_status)', async () => {
    vi.mocked(getAnthropic).mockReturnValue(
      makeAnthropicMock(makeCombinedJson()) as unknown as ReturnType<typeof getAnthropic>,
    );

    await expect(
      discoverVendorUniverse(
        {
          vertical: 'restaurant',
          locations: ['Austin, TX'],
          what_they_buy: ['produce', 'proteins'],
        },
        { orgId: 'org-test' },
      ),
    ).resolves.not.toThrow();
  });
});
