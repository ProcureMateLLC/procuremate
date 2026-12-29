import { crc32, inflateRawSync } from 'node:zlib';

const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 128;
const MAX_ROWS = 20_000;
const MAX_COLUMNS = 256;
const MAX_CELLS = 100_000;
const INPUT_ERROR =
  'This spreadsheet is too large or has an unsupported structure. Export the invoice as CSV and try again.';

function requireSafe(value: unknown): asserts value {
  if (!value) throw new Error(INPUT_ERROR);
}

interface Budget {
  bytes: number;
  rows: number;
  cells: number;
  tags: number;
  mergedCells: number;
}

function cellAddress(raw: string): { row: number; column: number } {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,5})$/.exec(raw);
  requireSafe(match?.[1] && match[2]);
  const column = [...match[1]].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  requireSafe(column <= MAX_COLUMNS && row <= MAX_ROWS);
  return { row, column };
}

function rangeCells(raw: string): number {
  const parts = raw.split(':');
  requireSafe(parts.length <= 2 && parts[0]);
  const start = cellAddress(parts[0]);
  const end = cellAddress(parts[1] ?? parts[0]);
  requireSafe(end.row >= start.row && end.column >= start.column);
  const cells = (end.row - start.row + 1) * (end.column - start.column + 1);
  requireSafe(cells <= MAX_CELLS);
  return cells;
}

/** Bound the XML model as well as inflated bytes (sparse indices can amplify it). */
function checkXml(bytes: Buffer, budget: Budget) {
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  requireSafe(!xml.includes('\0') && !/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml));
  const content = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g, '');
  const stack: string[] = [];
  // Quotes are part of a token, so an attribute containing '>' cannot hide a
  // later row/cell index from this preflight while ExcelJS still sees it.
  for (const token of content.matchAll(/<(?:[^<>"']|"[^"]*"|'[^']*')*>/g)) {
    const tag = token[0];
    requireSafe(++budget.tags <= 500_000);
    const close = /^<\/([\w:.-]+)\s*>$/.exec(tag);
    if (close) {
      requireSafe(stack.pop() === close[1]);
      continue;
    }
    const open = /^<([\w:.-]+)([\s\S]*?)\/?\s*>$/.exec(tag);
    requireSafe(open?.[1]);
    const name = open[1].split(':').at(-1);
    if (!/\/\s*>$/.test(tag)) {
      stack.push(open[1]);
      requireSafe(stack.length <= 64);
    }
    const attributes = new Map<string, string>();
    const rest = (open[2] ?? '').replace(
      /\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
      (_text, key: string, double: string | undefined, single: string | undefined) => {
        requireSafe(!attributes.has(key));
        attributes.set(key, double ?? single ?? '');
        return '';
      },
    );
    requireSafe(rest.trim() === '');
    if (name === 'row') {
      requireSafe(++budget.rows <= MAX_ROWS);
      const index = attributes.get('r');
      if (index !== undefined)
        requireSafe(/^[1-9]\d{0,5}$/.test(index) && Number(index) <= MAX_ROWS);
    }
    if (name === 'c') {
      requireSafe(++budget.cells <= MAX_CELLS);
      const address = attributes.get('r');
      if (address !== undefined) cellAddress(address);
    }
    if (name === 'col') {
      for (const field of ['min', 'max']) {
        const index = attributes.get(field);
        if (index !== undefined)
          requireSafe(/^[1-9]\d{0,3}$/.test(index) && Number(index) <= MAX_COLUMNS);
      }
    }
    for (const key of ['ref', 'sqref']) {
      const ranges = attributes.get(key);
      if (ranges !== undefined) {
        for (const range of ranges.trim().split(/\s+/)) {
          const cells = rangeCells(range);
          if (name === 'mergeCell') {
            budget.mergedCells += cells;
            requireSafe(budget.mergedCells <= MAX_CELLS);
          }
        }
      }
    }
  }
  requireSafe(stack.length === 0);
  // Defined names are reconciled into ranges by ExcelJS. Do not allow a named
  // range to construct a model larger than the cell bounds above.
  for (const match of content.matchAll(/<definedName\b[^>]*>([^<]*)<\/definedName>/g)) {
    for (const reference of (match[1] ?? '').split(',')) {
      const range = reference.slice(reference.lastIndexOf('!') + 1).trim();
      if (range === '#REF!') continue;
      // Print titles are whole rows/columns; bound them without expanding them.
      const rows = /^\$?([1-9]\d*):\$?([1-9]\d*)$/.exec(range);
      const columns = /^\$?([A-Z]+):\$?([A-Z]+)$/.exec(range);
      if (rows) requireSafe(Number(rows[1]) <= Number(rows[2]) && Number(rows[2]) <= MAX_ROWS);
      else if (columns) rangeCells(`${columns[1]}1:${columns[2]}1`);
      else rangeCells(range);
    }
  }
}

function checkExtra(buffer: Buffer, start: number, end: number) {
  while (start < end) {
    requireSafe(start + 4 <= end);
    const id = buffer.readUInt16LE(start);
    const size = buffer.readUInt16LE(start + 2);
    // JSZip honors Unicode Path even when the ordinary filename differs. Reject
    // that second name so every file ExcelJS parses received XML checks above.
    requireSafe(id !== 1 && id !== 0x7075 && start + 4 + size <= end);
    start += 4 + size;
  }
}

/** Validate and actually inflate bounded ZIP entries BEFORE handing bytes to ExcelJS. */
export function assertSafeXlsx(buffer: Buffer): void {
  requireSafe(buffer.length >= 22 && buffer.length <= MAX_ARCHIVE_BYTES);
  let end = buffer.length - 22;
  const minimum = Math.max(0, end - 65_535);
  while (end >= minimum && buffer.readUInt32LE(end) !== 0x06054b50) end--;
  requireSafe(end >= minimum && end + 22 + buffer.readUInt16LE(end + 20) === buffer.length);
  const entries = buffer.readUInt16LE(end + 10);
  const centralSize = buffer.readUInt32LE(end + 12);
  const centralStart = buffer.readUInt32LE(end + 16);
  requireSafe(buffer.readUInt16LE(end + 4) === 0 && buffer.readUInt16LE(end + 6) === 0);
  requireSafe(entries > 0 && entries <= MAX_ENTRIES && buffer.readUInt16LE(end + 8) === entries);
  requireSafe(centralStart + centralSize === end);
  const names = new Set<string>();
  const regions: { start: number; end: number }[] = [];
  const budget: Budget = { bytes: 0, rows: 0, cells: 0, tags: 0, mergedCells: 0 };
  let cursor = centralStart;
  for (let count = 0; count < entries; count++) {
    requireSafe(cursor + 46 <= end && buffer.readUInt32LE(cursor) === 0x02014b50);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const checksum = buffer.readUInt32LE(cursor + 16);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const inflated = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const local = buffer.readUInt32LE(cursor + 42);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    requireSafe(next <= end && nameLength > 0 && buffer.readUInt16LE(cursor + 34) === 0);
    requireSafe(buffer.readUInt16LE(cursor + 6) <= 20 && (flags & ~0x080e) === 0);
    requireSafe(
      (method === 0 || method === 8) &&
        inflated <= MAX_ENTRY_BYTES &&
        compressed <= MAX_ARCHIVE_BYTES,
    );
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes);
    requireSafe(
      !names.has(name) && !name.includes('\\') && !name.startsWith('/') && !name.includes('\0'),
    );
    requireSafe(!name.split('/').some((part) => part === '..' || part === '.'));
    names.add(name);
    checkExtra(buffer, cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength);
    requireSafe(local + 30 <= centralStart && buffer.readUInt32LE(local) === 0x04034b50);
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtraLength = buffer.readUInt16LE(local + 28);
    const dataStart = local + 30 + localNameLength + localExtraLength;
    requireSafe(dataStart + compressed <= centralStart);
    requireSafe(
      buffer.readUInt16LE(local + 6) === flags && buffer.readUInt16LE(local + 8) === method,
    );
    requireSafe(nameBytes.equals(buffer.subarray(local + 30, local + 30 + localNameLength)));
    checkExtra(buffer, local + 30 + localNameLength, dataStart);
    for (const [offset, expected] of [
      [14, checksum],
      [18, compressed],
      [22, inflated],
    ] as const) {
      const actual = buffer.readUInt32LE(local + offset);
      requireSafe(actual === expected || ((flags & 8) !== 0 && actual === 0));
    }
    let dataEnd = dataStart + compressed;
    if (flags & 8) {
      requireSafe(dataEnd + 12 <= centralStart);
      if (buffer.readUInt32LE(dataEnd) === 0x08074b50) dataEnd += 4;
      requireSafe(
        dataEnd + 12 <= centralStart &&
          buffer.readUInt32LE(dataEnd) === checksum &&
          buffer.readUInt32LE(dataEnd + 4) === compressed &&
          buffer.readUInt32LE(dataEnd + 8) === inflated,
      );
      dataEnd += 12;
    }
    regions.push({ start: local, end: dataEnd });
    const remaining = Math.min(MAX_ENTRY_BYTES, MAX_TOTAL_BYTES - budget.bytes);
    requireSafe(inflated <= remaining);
    const data = buffer.subarray(dataStart, dataStart + compressed);
    // The hard zlib cap is enforced against ACTUAL output, not the attacker's
    // advertised size. Never use an unbounded JSZip/ExcelJS inflate as a probe.
    const contents =
      method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, remaining) });
    requireSafe(
      contents.length === inflated && contents.length <= remaining && crc32(contents) === checksum,
    );
    budget.bytes += contents.length;
    if (name.endsWith('.xml') || name.endsWith('.rels')) checkXml(contents, budget);
    cursor = next;
  }
  requireSafe(cursor === end);
  regions.sort((a, b) => a.start - b.start);
  let position = 0;
  for (const region of regions) {
    requireSafe(region.start === position); // No overlapping, hidden or unlisted local entries.
    position = region.end;
  }
  requireSafe(
    position === centralStart && names.has('[Content_Types].xml') && names.has('xl/workbook.xml'),
  );
}
