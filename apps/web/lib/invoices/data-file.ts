import ExcelJS from 'exceljs';
import { assertSafeXlsx } from './xlsx-limits';

/**
 * Non-vision invoice intake. Claude vision only reads images + PDF, so data
 * files (CSV / TSV / plain text / JSON / Excel) are converted to plain text
 * here and fed to the text-extraction path instead.
 */

const TEXT_MIME = new Set([
  'text/csv',
  'application/csv',
  'text/tab-separated-values',
  'text/plain',
  'application/json',
]);

const EXCEL_MIME = new Set([
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

export type DataFileFormat = 'text' | 'excel';

/** Classify an upload as a text-ish data file, a spreadsheet, or neither. */
export function dataFileFormat(mimeType: string, filename: string): DataFileFormat | null {
  const lower = filename.toLowerCase();
  if (TEXT_MIME.has(mimeType) || /\.(csv|tsv|txt|json)$/.test(lower)) return 'text';
  if (EXCEL_MIME.has(mimeType) || /\.(xlsx|xls)$/.test(lower)) return 'excel';
  return null;
}

/** Render a supported data file to plain text for the LLM extractor. */
export async function dataFileToText(
  buffer: Buffer,
  mimeType: string,
  filename: string,
): Promise<string> {
  const fmt = dataFileFormat(mimeType, filename);
  if (fmt === 'text') return buffer.toString('utf-8');
  if (fmt === 'excel') return excelToText(buffer);
  throw new Error(`Unsupported data file type: ${mimeType || filename}`);
}

async function excelToText(buffer: Buffer): Promise<string> {
  assertSafeXlsx(buffer);
  const workbook = new ExcelJS.Workbook();
  // ExcelJS reads the OOXML (.xlsx) format. Cast to its own declared param type
  // to sidestep the @types/node Buffer-generic mismatch at the library boundary.
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);

  const out: string[] = [];
  workbook.eachSheet((sheet) => {
    out.push(`# Sheet: ${sheet.name}`);
    sheet.eachRow((row) => {
      const values = Array.isArray(row.values) ? row.values.slice(1) : [];
      out.push(values.map(cellText).join('\t'));
    });
  });
  return out.join('\n');
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    // ExcelJS cell values can be rich-text / formula / hyperlink objects.
    const o = value as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text;
    if (typeof o.result === 'string') return o.result;
    if (typeof o.result === 'number' || typeof o.result === 'boolean') return String(o.result);
    if (Array.isArray(o.richText)) {
      return o.richText
        .map((t) => {
          const txt = (t as { text?: unknown }).text;
          return typeof txt === 'string' ? txt : '';
        })
        .join('');
    }
    if (typeof o.hyperlink === 'string') return o.hyperlink;
  }
  return '';
}
