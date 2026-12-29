import { describe, expect, it } from 'vitest';
import { crc32, deflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import { assertSafeXlsx } from '../xlsx-limits';
import { dataFileToText } from '../data-file';

// Small real ZIP fixtures exercise actual inflate, not only declared metadata.
function archive(
  entries: { name: string; body: string; declaredSize?: number; unicodeName?: string }[],
): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const extra = entry.unicodeName
      ? Buffer.alloc(9 + Buffer.byteLength(entry.unicodeName))
      : Buffer.alloc(0);
    if (entry.unicodeName) {
      extra.writeUInt16LE(0x7075, 0);
      extra.writeUInt16LE(extra.length - 4, 2);
      extra[4] = 1;
      extra.writeUInt32LE(crc32(name), 5);
      extra.write(entry.unicodeName, 9);
    }
    const bytes = Buffer.from(entry.body);
    const compressed = deflateRawSync(bytes);
    const size = entry.declaredSize ?? bytes.length;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(size, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(extra.length, 28);
    local.push(header, name, extra, compressed);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(8, 10);
    directory.writeUInt32LE(crc32(bytes), 16);
    directory.writeUInt32LE(compressed.length, 20);
    directory.writeUInt32LE(size, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt16LE(extra.length, 30);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name, extra);
    offset += header.length + name.length + extra.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

const base = [
  { name: '[Content_Types].xml', body: '<Types/>' },
  { name: 'xl/workbook.xml', body: '<workbook/>' },
];

describe('XLSX preflight', () => {
  it('keeps ordinary ExcelJS invoice workbooks readable', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Invoice');
    sheet.addRow(['Item', 'Quantity', 'Price']);
    sheet.addRow(['Beans & rice', 3, 2.5]);
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    const text = await dataFileToText(bytes, '', 'invoice.xlsx');
    expect(text).toContain('Beans & rice\t3\t2.5');
  });

  it.each([undefined, 1])(
    'rejects excessive actual inflation (declared size %s)',
    (declaredSize) => {
      const bytes = archive([
        ...base,
        { name: 'xl/sharedStrings.xml', body: 'x'.repeat(5 * 1024 * 1024), declaredSize },
      ]);
      expect(bytes.length).toBeLessThan(10_000);
      expect(() => assertSafeXlsx(bytes)).toThrow();
    },
  );

  it.each([
    '<worksheet><row r="1048576"><c r="XFD1048576"/></row></worksheet>',
    '<worksheet><mergeCells><mergeCell ref="A1:IV20000"/></mergeCells></worksheet>',
    '<!DOCTYPE foo [<!ENTITY x "amplify">]><worksheet/>',
  ])('rejects XML model expansion before workbook construction', (body) => {
    expect(() =>
      assertSafeXlsx(archive([...base, { name: 'xl/worksheets/sheet1.xml', body }])),
    ).toThrow();
  });

  it('rejects duplicate ZIP names that could select different validated and loaded content', () => {
    expect(() => assertSafeXlsx(archive([...base, base[1]!]))).toThrow();
  });

  it('rejects Unicode Path aliases that hide worksheet XML under a binary name', () => {
    const bytes = archive([
      ...base,
      {
        name: 'payload.bin',
        unicodeName: 'xl/worksheets/sheet1.xml',
        body: '<worksheet><row r="20001"><c r="A20001"/></row></worksheet>',
      },
    ]);
    expect(() => assertSafeXlsx(bytes)).toThrow();
  });
});
