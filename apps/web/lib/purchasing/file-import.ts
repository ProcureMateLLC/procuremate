import { z } from 'zod';
import { MINOR_PATTERN } from '@procuremate/shared-types';

export const IMPORT_VERSION = 'manual-purchase-import-v1';
export const IMPORT_MAX_BYTES = 262_144;
export const IMPORT_MAX_ROWS = 500;
export const IMPORT_FIELDS = [
  'id',
  'kind',
  'date',
  'supplier',
  'currency',
  'exponent',
  'amountMinor',
  'reference',
  'description',
  'category',
  'relatedRecordId',
  'inventoryItemId',
] as const;
const requiredFields = IMPORT_FIELDS.slice(0, 7);
const name = z.string().trim().min(1).max(100);
export const importMappingSchema = z.strictObject({
  id: name,
  kind: name,
  date: name,
  supplier: name,
  currency: name,
  exponent: name,
  amountMinor: name,
  reference: name.nullable(),
  description: name.nullable(),
  category: name.nullable(),
  relatedRecordId: name.nullable(),
  inventoryItemId: name.nullable().optional(),
});
export type ImportMapping = z.infer<typeof importMappingSchema>;
export const importPreviewSchema = z.strictObject({
  format: z.enum(['csv', 'json']),
  content: z.string().max(IMPORT_MAX_BYTES),
  mapping: importMappingSchema,
});
const optional = z.string().trim().min(1).max(300).nullable();
export const importRecordSchema = z
  .strictObject({
    id: z.string().trim().min(1).max(150),
    kind: z.enum(['purchase', 'payment', 'credit', 'refund']),
    date: z.iso.date(),
    supplier: z.string().trim().min(1).max(300),
    currency: z.string().regex(/^[A-Z]{3}$/),
    exponent: z.number().int().min(0).max(18),
    amountMinor: z.string().regex(MINOR_PATTERN),
    reference: optional,
    description: optional,
    category: optional,
    relatedRecordId: z.string().trim().min(1).max(150).nullable(),
    inventoryItemId: z.uuid().nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (!MINOR_PATTERN.test(value.amountMinor)) return;
    const amount = BigInt(value.amountMinor);
    if (value.kind === 'credit' || value.kind === 'refund' ? amount > 0n : amount < 0n)
      ctx.addIssue({
        code: 'custom',
        message: 'Purchases/payments must be nonnegative; credits/refunds nonpositive',
      });
    if (value.relatedRecordId === value.id)
      ctx.addIssue({ code: 'custom', message: 'A record cannot refer to itself' });
  });
export type ImportRecord = z.infer<typeof importRecordSchema>;

/** Bounded strict CSV reader. Cells are inert text, including spreadsheet formulas. */
function csvCells(content: string) {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false,
    closed = false;
  const endCell = () => {
    if (cell.length > 300 || row.length >= 64) throw new Error('File exceeds cell or column limit');
    row.push(cell);
    cell = '';
    closed = false;
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
    if (rows.length > IMPORT_MAX_ROWS + 1) throw new Error('At most 500 records are supported');
  };
  for (let i = 0; i < content.length; i++) {
    const c = content[i]!;
    if (quoted) {
      if (c === '"') {
        if (content[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else cell += c;
    } else if (c === ',') endCell();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && content[i + 1] === '\n') i++;
      endRow();
    } else if (c === '"' && cell === '' && !closed) quoted = true;
    else {
      if (closed || c === '"') throw new Error('Malformed CSV quoting');
      cell += c;
    }
    if (cell.length > 300) throw new Error('File exceeds cell limit');
  }
  if (quoted) throw new Error('Unterminated CSV quote');
  if (cell || closed || row.length) endRow();
  return rows;
}

export function readPurchaseFile(format: 'csv' | 'json', raw: string) {
  if (new TextEncoder().encode(raw).byteLength > IMPORT_MAX_BYTES)
    throw new Error('File must be at most 256 KiB');
  const content = raw.replace(/^\uFEFF/, '');
  let columns: string[], rows: Record<string, string>[];
  if (format === 'csv') {
    const cells = csvCells(content);
    columns = cells.shift() ?? [];
    rows = cells.map((cells) => {
      if (cells.length !== columns.length) throw new Error('CSV row width differs from its header');
      return Object.fromEntries(columns.map((column, i) => [column, cells[i]!]));
    });
  } else {
    const values: unknown = JSON.parse(content);
    if (!Array.isArray(values) || values.length > IMPORT_MAX_ROWS)
      throw new Error('Expected at most 500 JSON records');
    const keys = new Set<string>();
    rows = values.map((value: unknown) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new Error('JSON records must be objects');
      return Object.fromEntries(
        Object.entries(value).map(([key, cell]: [string, unknown]) => {
          // No float-to-string coercion. JSON financial values must be exact strings.
          if (typeof cell !== 'string' && cell !== null)
            throw new Error('JSON cells must be strings or null');
          if (cell !== null && cell.length > 300) throw new Error('File exceeds cell limit');
          keys.add(key);
          return [key, cell ?? ''];
        }),
      );
    });
    columns = [...keys];
  }
  if (
    !rows.length ||
    !columns.length ||
    columns.length > 64 ||
    new Set(columns).size !== columns.length ||
    columns.some(
      (c) => !c.trim() || c.length > 100 || ['__proto__', 'constructor', 'prototype'].includes(c),
    )
  )
    throw new Error('Expected records with distinct, bounded column names');
  return { columns, rows };
}

export function previewPurchaseFile(input: unknown) {
  const parsed = importPreviewSchema.parse(input);
  const table = readPurchaseFile(parsed.format, parsed.content);
  const mapped = Object.values(parsed.mapping).filter((v): v is string => typeof v === 'string');
  if (new Set(mapped).size !== mapped.length || mapped.some((c) => !table.columns.includes(c)))
    throw new Error('Choose a different existing column for each mapped field');
  const issues: { row: number; message: string }[] = [];
  const excluded: { row: number; kind: string }[] = [];
  const records: ImportRecord[] = [];
  const seen = new Map<string, string>(),
    precision = new Map<string, number>();
  let duplicateRows = 0;
  table.rows.forEach((row, index) => {
    const value = Object.fromEntries(
      IMPORT_FIELDS.filter(
        (field) => field !== 'inventoryItemId' || parsed.mapping.inventoryItemId,
      ).map((field) => {
        const column = parsed.mapping[field];
        const text = column == null ? '' : (row[column]?.trim() ?? '');
        return [
          field,
          field === 'exponent'
            ? /^(0|[1-9]|1[0-8])$/.test(text)
              ? Number(text)
              : null
            : text || (requiredFields.includes(field) ? '' : null),
        ];
      }),
    );
    if (['transfer', 'customer_sale', 'nonexpense'].includes(String(value.kind))) {
      excluded.push({ row: index + 1, kind: String(value.kind) });
      return;
    }
    const result = importRecordSchema.safeParse(value);
    if (!result.success) {
      issues.push({
        row: index + 1,
        message: result.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      });
      return;
    }
    const record = result.data,
      fingerprint = JSON.stringify(record),
      previous = seen.get(record.id);
    if (previous !== undefined) {
      if (previous !== fingerprint)
        issues.push({ row: index + 1, message: 'Conflicting records share a stable ID' });
      else duplicateRows++;
      return;
    }
    seen.set(record.id, fingerprint);
    const priorPrecision = precision.get(record.currency);
    if (priorPrecision !== undefined && priorPrecision !== record.exponent)
      issues.push({ row: index + 1, message: 'Currency precision conflicts within this file' });
    precision.set(record.currency, record.exponent);
    records.push(record);
  });
  const totals = new Map<
    string,
    {
      currency: string;
      exponent: number;
      purchases: bigint;
      credits: bigint;
      payments: bigint;
      refunds: bigint;
    }
  >();
  for (const record of records) {
    const key = `${record.currency}:${record.exponent}`;
    const total = totals.get(key) ?? {
      currency: record.currency,
      exponent: record.exponent,
      purchases: 0n,
      credits: 0n,
      payments: 0n,
      refunds: 0n,
    };
    const bucket = {
      purchase: 'purchases',
      credit: 'credits',
      payment: 'payments',
      refund: 'refunds',
    } as const;
    total[bucket[record.kind]] += BigInt(record.amountMinor);
    totals.set(key, total);
  }
  return {
    version: IMPORT_VERSION,
    ready: issues.length === 0 && records.length > 0,
    records,
    excluded,
    issues,
    coverage: {
      sourceRows: table.rows.length,
      financialRecords: records.length,
      duplicateRows,
      excludedRows: excluded.length,
      invalidRows: issues.length,
      mode: 'manual_file' as const,
    },
    totals: [...totals.values()].map((v) => ({
      ...v,
      purchases: String(v.purchases),
      credits: String(v.credits),
      payments: String(v.payments),
      refunds: String(v.refunds),
    })),
  };
}
export type PurchaseFilePreview = ReturnType<typeof previewPurchaseFile>;
