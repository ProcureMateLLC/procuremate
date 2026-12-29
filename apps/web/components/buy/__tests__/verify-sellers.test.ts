import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifiableVendorIds, verifySellers } from '../verify-sellers';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const fetchMock = vi.fn();
beforeEach(() => vi.stubGlobal('fetch', fetchMock));
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('verifiableVendorIds', () => {
  it('keeps real vendor rows once each, never a synthetic or missing id', () => {
    expect(verifiableVendorIds([A, 'v:canon-1', '', null, undefined, A, B])).toEqual([A, B]);
  });
});

describe('verifySellers', () => {
  it('clears only the verification flag on each seller', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true }) });
    await expect(verifySellers([A, B])).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls.map(([url]) => url as string)).toEqual([
      `/api/vendors/${A}`,
      `/api/vendors/${B}`,
    ]);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).method).toBe('PATCH');
      expect(JSON.parse((init as RequestInit).body as string)).toEqual({
        verify_before_ordering: false,
      });
    }
  });

  it('stops at the first refusal and says why', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { message: 'No permission' } }),
    });
    await expect(verifySellers([A, B])).resolves.toEqual({ ok: false, message: 'No permission' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
