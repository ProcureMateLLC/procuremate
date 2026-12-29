import { describe, it, expect, vi } from 'vitest';
import { getGrantedCapabilities, withResearchAccess } from '../capabilities';

const RESEARCH = 'recommendation.research';

function makeMockSb(opts: {
  userRole?: { role: string } | null;
  caps?: { capability: string }[] | null;
  capsError?: { message: string } | null;
}) {
  return {
    from: vi.fn((table: string) => {
      if (table === 'users') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: opts.userRole ?? null,
                error: null,
              }),
            }),
          }),
        };
      }
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue({
              data: opts.caps ?? null,
              error: opts.capsError ?? null,
            }),
          }),
        }),
      };
    }),
  };
}

describe('getGrantedCapabilities', () => {
  it('returns the list of capabilities granted to the user role', async () => {
    const sb = makeMockSb({
      userRole: { role: 'owner' },
      caps: [
        { capability: 'inventory.create' },
        { capability: 'recommendation.act' },
        { capability: 'settings.write' },
      ],
    });
    const caps = await getGrantedCapabilities(sb as never, 'user-1');
    expect(caps).toEqual(['inventory.create', 'recommendation.act', 'settings.write']);
  });

  it('returns [] when the user has no granted rows', async () => {
    const sb = makeMockSb({ userRole: { role: 'staff' }, caps: [] });
    const caps = await getGrantedCapabilities(sb as never, 'user-1');
    expect(caps).toEqual([]);
  });

  it('returns [] when the user row does not exist', async () => {
    const sb = makeMockSb({ userRole: null });
    const caps = await getGrantedCapabilities(sb as never, 'user-1');
    expect(caps).toEqual([]);
  });

  it('throws on DB error', async () => {
    const sb = makeMockSb({
      userRole: { role: 'owner' },
      caps: null,
      capsError: { message: 'boom' },
    });
    await expect(getGrantedCapabilities(sb as never, 'user-1')).rejects.toThrow('boom');
  });
});

describe('withResearchAccess', () => {
  it('grants research to an owner even when the DB seed is missing it', () => {
    expect(withResearchAccess([], 'owner')).toEqual([RESEARCH]);
  });

  it('grants research to a manager', () => {
    expect(withResearchAccess(['inventory.create'], 'manager')).toContain(RESEARCH);
  });

  it('never duplicates an already-granted research capability', () => {
    const result = withResearchAccess([RESEARCH, 'inventory.create'], 'owner');
    expect(result.filter((c) => c === RESEARCH)).toHaveLength(1);
  });

  it('strips research from staff even if a stray DB row granted it', () => {
    expect(withResearchAccess([RESEARCH, 'inventory.create'], 'staff')).toEqual([
      'inventory.create',
    ]);
  });

  it('leaves non-research capabilities untouched', () => {
    const caps = ['inventory.create', 'recommendation.act', 'vendor.manage'];
    const result = withResearchAccess(caps, 'manager');
    for (const c of caps) expect(result).toContain(c);
  });
});
