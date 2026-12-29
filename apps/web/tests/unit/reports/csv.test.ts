import { describe, expect, it } from 'vitest';
import { csvResponse, toCsv } from '@/lib/reports/csv';

describe('toCsv', () => {
  it('returns empty string for empty rows', () => {
    expect(toCsv([])).toBe('');
  });

  it('emits headers then values for a single row', () => {
    expect(toCsv([{ name: 'Gloves', qty: 12 }])).toBe('name,qty\nGloves,12');
  });

  it('emits all rows in order', () => {
    expect(
      toCsv([
        { name: 'Gloves', qty: 12 },
        { name: 'Bandages', qty: 5 },
      ]),
    ).toBe('name,qty\nGloves,12\nBandages,5');
  });

  it('uses keys from the first row as headers (later rows can have missing keys)', () => {
    const csv = toCsv([{ name: 'Gloves', qty: 12 }, { name: 'Bandages' }]);
    expect(csv.split('\n')[0]).toBe('name,qty');
    // Missing values render as empty strings
    expect(csv.endsWith('\nBandages,')).toBe(true);
  });

  it('renders null and undefined as empty strings', () => {
    expect(toCsv([{ a: null, b: undefined, c: 'x' }])).toBe('a,b,c\n,,x');
  });

  it('quotes values containing commas', () => {
    expect(toCsv([{ name: 'Apples, red', qty: 1 }])).toBe('name,qty\n"Apples, red",1');
  });

  it('quotes values containing newlines', () => {
    expect(toCsv([{ note: 'line1\nline2' }])).toBe('note\n"line1\nline2"');
  });

  it('escapes embedded double quotes', () => {
    expect(toCsv([{ name: 'He said "hi"' }])).toBe('name\n"He said ""hi"""');
  });

  it('JSON-stringifies object and array values (no [object Object] leakage)', () => {
    expect(toCsv([{ tags: ['a', 'b'] }])).toBe('tags\n"[""a"",""b""]"');
    expect(toCsv([{ meta: { id: 1 } }])).toBe('meta\n"{""id"":1}"');
  });

  it('stringifies booleans and numbers as-is', () => {
    expect(toCsv([{ ok: true, n: 0, flag: false }])).toBe('ok,n,flag\ntrue,0,false');
  });
});

describe('csvResponse', () => {
  it('returns a Response with CSV content-type and a filename', async () => {
    const res = csvResponse([{ a: 1 }], 'export.csv');
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="export.csv"');
    expect(await res.text()).toBe('a\n1');
  });
});
