import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/claude/client', () => ({ FAST_MODEL: 'claude-haiku-test', getAnthropic: vi.fn() }));

import { getAnthropic } from '@/lib/claude/client';
import { classifyVendors } from '@/lib/vendor-universe/classify';

function mockClaudeText(text: string) {
  vi.mocked(getAnthropic).mockReturnValue({
    messages: {
      create: vi.fn().mockResolvedValue({
        content: [{ type: 'text', text }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    },
  } as never);
}

describe('classifyVendors', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('parses tier, verify flag, and is_retailer for each vendor', async () => {
    mockClaudeText(
      JSON.stringify({
        vendors: [
          { name: 'Sysco', tier: 1, verify_before_ordering: false, is_retailer: true },
          { name: 'FinOps Weekly', tier: 3, verify_before_ordering: true, is_retailer: false },
        ],
      }),
    );

    const result = await classifyVendors(
      [
        { name: 'Sysco', website: 'sysco.com' },
        { name: 'FinOps Weekly', website: 'learn.finopsweekly.com' },
      ],
      'homeless_shelter',
      { orgId: 'org-test' },
    );

    expect(result.get('sysco')).toEqual({
      tier: 1,
      verify_before_ordering: false,
      is_retailer: true,
    });
    expect(result.get('finops weekly')).toEqual({
      tier: 3,
      verify_before_ordering: true,
      is_retailer: false,
    });
  });

  it('treats a missing is_retailer as true (never purge on an ambiguous answer)', async () => {
    mockClaudeText(
      JSON.stringify({
        vendors: [{ name: 'Acme Supply', tier: 2, verify_before_ordering: false }],
      }),
    );

    const result = await classifyVendors(
      [{ name: 'Acme Supply', website: null }],
      'homeless_shelter',
      { orgId: 'org-test' },
    );
    expect(result.get('acme supply')?.is_retailer).toBe(true);
  });

  it('falls back to tier 3 + verify + assumed-retailer when the response is unparseable', async () => {
    mockClaudeText('not json');

    const result = await classifyVendors([{ name: 'Mystery Co', website: null }], 'restaurant', {
      orgId: 'org-test',
    });
    expect(result.get('mystery co')).toEqual({
      tier: 3,
      verify_before_ordering: true,
      is_retailer: true,
    });
  });
});
