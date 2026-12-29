import { describe, it, expect } from 'vitest';
import { dataFileFormat, dataFileToText } from '../data-file';

describe('dataFileFormat', () => {
  it('classifies CSV/TSV/text/json as text — by MIME or extension', () => {
    expect(dataFileFormat('text/csv', 'a.csv')).toBe('text');
    expect(dataFileFormat('', 'a.csv')).toBe('text'); // empty MIME, extension wins
    expect(dataFileFormat('application/octet-stream', 'export.tsv')).toBe('text');
    expect(dataFileFormat('text/plain', 'notes.txt')).toBe('text');
  });

  it('classifies Excel as excel', () => {
    expect(
      dataFileFormat(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'book.xlsx',
      ),
    ).toBe('excel');
    expect(dataFileFormat('', 'book.xlsx')).toBe('excel');
  });

  it('returns null for unsupported types', () => {
    expect(dataFileFormat('image/png', 'a.png')).toBeNull();
    expect(dataFileFormat('application/pdf', 'a.pdf')).toBeNull();
  });
});

describe('dataFileToText', () => {
  it('returns CSV content verbatim as UTF-8 text', async () => {
    const csv = 'item,qty,price\nBeans,24,1.50\nRice,10,2.00\n';
    const text = await dataFileToText(Buffer.from(csv, 'utf-8'), 'text/csv', 'order.csv');
    expect(text).toBe(csv);
  });

  it('throws on an unsupported type', async () => {
    await expect(dataFileToText(Buffer.from('x'), 'image/png', 'a.png')).rejects.toThrow();
  });
});
