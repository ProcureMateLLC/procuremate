import { describe, expect, it } from 'vitest';
import { loadShipToOptions } from '../ship-to-load';

function sbReturning(rows: unknown[]) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          order: () => Promise.resolve({ data: rows, error: null }),
        }),
      }),
    }),
  } as never;
}

const complete = {
  id: 'loc-1',
  name: 'Main building',
  ship_to_name: 'Main Receiving',
  address_line1: '120 Ocean Pkwy',
  address_line2: null,
  city: 'Brooklyn',
  state: 'NY',
  postal_code: '11218',
  phone: '7185551234',
};

describe('loadShipToOptions', () => {
  it('returns a usable shipTo for a complete address', async () => {
    const [opt] = await loadShipToOptions(sbReturning([complete]), 'o-1');
    expect(opt?.complete).toBe(true);
    expect(opt?.shipTo).toEqual({
      name: 'Main Receiving',
      line1: '120 Ocean Pkwy',
      line2: null,
      city: 'Brooklyn',
      state: 'NY',
      postalCode: '11218',
      phone: '7185551234',
    });
  });

  it('falls back to the building name when ship_to_name is blank', async () => {
    const [opt] = await loadShipToOptions(
      sbReturning([{ ...complete, ship_to_name: '  ' }]),
      'o-1',
    );
    expect(opt?.shipTo?.name).toBe('Main building');
  });

  it.each(['address_line1', 'city', 'state', 'postal_code', 'phone'])(
    'marks a building missing %s as incomplete and unshippable',
    async (field) => {
      const [opt] = await loadShipToOptions(sbReturning([{ ...complete, [field]: null }]), 'o-1');
      expect(opt?.complete).toBe(false);
      expect(opt?.shipTo).toBeNull();
    },
  );

  it('treats whitespace-only fields as missing', async () => {
    const [opt] = await loadShipToOptions(sbReturning([{ ...complete, city: '   ' }]), 'o-1');
    expect(opt?.complete).toBe(false);
  });
});
