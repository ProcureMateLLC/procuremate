import { describe, expect, it, vi } from 'vitest';
import { updateBuildingShipTo } from '../building-writes';

describe('updateBuildingShipTo', () => {
  it('writes the address scoped to BOTH the id and the organization', async () => {
    const eqCalls: [string, string][] = [];
    const update = vi.fn(() => ({
      eq: (col: string, val: string) => {
        eqCalls.push([col, val]);
        return {
          eq: (col2: string, val2: string) => {
            eqCalls.push([col2, val2]);
            return Promise.resolve({ error: null });
          },
        };
      },
    }));
    const sb = { from: () => ({ update }) } as never;

    await updateBuildingShipTo(sb, 'loc-1', 'org-1', {
      shipToName: 'Receiving',
      addressLine1: '1 St',
      addressLine2: null,
      city: 'BK',
      state: 'NY',
      postalCode: '11218',
      phone: '7185551234',
    });

    // Tenant guard: the write is pinned to the caller's org, not just the id.
    expect(eqCalls).toContainEqual(['id', 'loc-1']);
    expect(eqCalls).toContainEqual(['organization_id', 'org-1']);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ address_line1: '1 St', postal_code: '11218' }),
    );
  });

  it('throws when the update errors', async () => {
    const sb = {
      from: () => ({
        update: () => ({ eq: () => ({ eq: () => Promise.resolve({ error: { message: 'no' } }) }) }),
      }),
    } as never;
    await expect(
      updateBuildingShipTo(sb, 'loc-1', 'org-1', {
        shipToName: null,
        addressLine1: '1 St',
        addressLine2: null,
        city: 'BK',
        state: 'NY',
        postalCode: '11218',
        phone: '7185551234',
      }),
    ).rejects.toBeTruthy();
  });
});
