import { describe, it, expect } from 'vitest';
import { clearFieldsFromPatch } from '../clear-fields';

describe('clearFieldsFromPatch', () => {
  it('treats an explicit null as "blank this field"', () => {
    expect(clearFieldsFromPatch({ primary_vendor: null })).toEqual(['primary_vendor']);
  });

  it('leaves omitted fields alone', () => {
    // The critical distinction: absent must NOT clear, or a rename would wipe
    // every field the sheet did not send.
    expect(clearFieldsFromPatch({ display_name: 'Gloves' })).toEqual([]);
  });

  it('does not clear a field that was given a value', () => {
    expect(clearFieldsFromPatch({ primary_vendor: 'Uline', brand: 'Kimberly' })).toEqual([]);
  });

  it('clears a reorder point of null but not one of 0', () => {
    // 0 is a real par ("no par here"), null is "stop tracking a par".
    expect(clearFieldsFromPatch({ reorder_point: null })).toEqual(['reorder_point']);
    expect(clearFieldsFromPatch({ reorder_point: 0 })).toEqual([]);
  });

  it('collects every nulled field', () => {
    expect(
      clearFieldsFromPatch({
        category: null,
        zone_id: null,
        reorder_point: null,
        unit: null,
        primary_vendor: null,
        brand: null,
      }),
    ).toEqual(['category', 'zone_id', 'reorder_point', 'unit', 'primary_vendor', 'brand']);
  });

  it('never asks to clear a column the RPC refuses', () => {
    // display_name and room_id are not clearable — the RPC raises on them.
    expect(clearFieldsFromPatch({ display_name: null, location_id: null })).toEqual([]);
  });

  it('ignores unrelated keys', () => {
    expect(clearFieldsFromPatch({ unit_cost: null, quantity: null })).toEqual([]);
  });
});
