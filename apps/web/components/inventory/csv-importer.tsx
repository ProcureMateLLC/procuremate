'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { track } from '@/lib/analytics/track';
import { useToast } from '@/components/ui/toast';

interface ParsedRow {
  display_name: string;
  category?: string;
  quantity_on_hand: number;
  reorder_point?: number;
  unit?: string;
  source?: string;
}

export function CsvImporter({
  embedded = false,
  onDone,
}: {
  /** Render without the outer Card chrome (e.g. inside the Import dropdown). */
  embedded?: boolean;
  /** Called after a successful import — lets a containing popover close itself. */
  onDone?: () => void;
} = {}) {
  const router = useRouter();
  const toast = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ParsedRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  // Row indices (into `preview`) the user has ticked for bulk removal.
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [result, setResult] = useState<{
    inserted: number;
    updated: number;
    skipped: number;
  } | null>(null);

  function pickFiles(files: FileList | null) {
    setFile(files?.[0] ?? null);
    setPreview(null);
    setSelected(new Set());
    setResult(null);
  }

  async function parseFile() {
    if (!file) return;
    setError(null);
    setResult(null);
    setSelected(new Set());
    try {
      const isXlsx = /\.xlsx$/i.test(file.name) || file.type.includes('spreadsheet');
      if (isXlsx) {
        setPreview(await parseXlsx(file));
      } else {
        setPreview(parseCsv(await file.text()));
      }
    } catch (err) {
      setError((err as Error).message);
    }
  }

  function toggleRow(i: number) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }

  function removeSelected() {
    if (!preview) return;
    const next = preview.filter((_, i) => !selected.has(i));
    setPreview(next.length ? next : null);
    setSelected(new Set());
  }

  async function upload() {
    if (!preview) return;
    setBusy(true);
    setError(null);
    const res = await fetch('/api/inventory/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows: preview }),
    });
    setBusy(false);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setError(body?.error?.message ?? 'Import failed');
      return;
    }
    const json = await res.json();
    setResult(json.data);
    track('inventory_csv_imported', {
      rows: preview.length,
      inserted: json.data?.inserted ?? 0,
      updated: json.data?.updated ?? 0,
    });
    toast.success(
      `Imported ${json.data?.inserted ?? 0} new items`,
      `${json.data?.updated ?? 0} updated · ${json.data?.skipped ?? 0} skipped.`,
    );
    setPreview(null);
    setFile(null);
    router.refresh();
    onDone?.();
  }

  const title = 'Upload CSV or Excel';

  const body = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        onChange={(e) => pickFiles(e.target.files)}
      />
      <div
        role="button"
        tabIndex={0}
        onClick={() => fileInputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInputRef.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          pickFiles(e.dataTransfer.files);
        }}
        className={`flex w-full cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed p-4 text-center transition-colors ${dragActive ? 'border-aqua bg-aqua/10' : 'border-input'}`}
      >
        {file ? (
          <p className="text-body-sm font-medium text-navy">{file.name}</p>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              onClick={(e) => {
                e.stopPropagation();
                fileInputRef.current?.click();
              }}
            >
              Choose file
            </Button>
            <span className="text-body-sm text-muted-foreground">or drop a .csv / .xlsx</span>
          </>
        )}
      </div>
      {/* /api/inventory/import/template already served a filled-in sample, but
          nothing linked it — users arrived at the importer with no idea which
          columns it wants. stopPropagation so it doesn't open the file picker. */}
      <a
        href="/api/inventory/import/template"
        onClick={(e) => e.stopPropagation()}
        className="text-body-sm text-muted-foreground underline underline-offset-2"
        download
      >
        Not sure of the format? Download a sample CSV
      </a>
      {error && <p className="text-body-sm text-destructive">{error}</p>}
      {result && (
        <p className="w-full rounded-md bg-green-soft p-3 text-body-sm font-medium text-green">
          Imported {result.inserted} new, updated {result.updated} existing, skipped{' '}
          {result.skipped}.
        </p>
      )}

      {!preview ? (
        <div className="flex w-full justify-center">
          <Button
            onClick={() => void parseFile()}
            disabled={!file}
            className={
              file ? '' : 'bg-muted text-muted-foreground hover:bg-muted hover:shadow-none'
            }
          >
            Parse
          </Button>
        </div>
      ) : (
        <div className="w-full space-y-3 text-left">
          <div className="rounded-md border">
            <div className="border-b bg-muted px-3 py-2 text-xs font-medium">
              Preview ({preview.length} row{preview.length === 1 ? '' : 's'})
            </div>
            <div className="max-h-72 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-muted/60 text-left">
                  <tr>
                    <th className="w-8 px-2 py-1">
                      <input
                        type="checkbox"
                        aria-label="Select all rows"
                        className="align-middle accent-aqua"
                        checked={selected.size === preview.length}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked ? new Set(preview.map((_, i) => i)) : new Set(),
                          )
                        }
                      />
                    </th>
                    <th className="px-2 py-1">Item</th>
                    <th className="px-2 py-1">Category</th>
                    <th className="px-2 py-1 text-right">Qty</th>
                    <th className="px-2 py-1 text-right">Reorder</th>
                    <th className="px-2 py-1">Unit</th>
                    <th className="px-2 py-1">Source</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.slice(0, 50).map((r, i) => (
                    <tr key={i} className={selected.has(i) ? 'border-t bg-aqua/10' : 'border-t'}>
                      <td className="px-2 py-1">
                        <input
                          type="checkbox"
                          aria-label={`Select ${r.display_name}`}
                          className="align-middle accent-aqua"
                          checked={selected.has(i)}
                          onChange={() => toggleRow(i)}
                        />
                      </td>
                      <td className="px-2 py-1">{r.display_name}</td>
                      <td className="px-2 py-1">{r.category ?? ''}</td>
                      <td className="px-2 py-1 text-right">{r.quantity_on_hand}</td>
                      <td className="px-2 py-1 text-right">{r.reorder_point ?? ''}</td>
                      <td className="px-2 py-1">{r.unit ?? ''}</td>
                      <td className="px-2 py-1">{r.source ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {preview.length > 50 && (
                <p className="px-2 py-2 text-tiny font-medium uppercase tracking-wider text-navy-50">
                  +{preview.length - 50} more not shown.
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center justify-between gap-2">
            <Button
              variant="outline"
              onClick={removeSelected}
              disabled={selected.size === 0}
              className={selected.size === 0 ? 'invisible' : 'text-destructive'}
            >
              Remove {selected.size}
            </Button>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setPreview(null)}>
                Cancel
              </Button>
              <Button onClick={() => void upload()} disabled={busy}>
                {busy
                  ? 'Importing…'
                  : `Import ${preview.length} row${preview.length === 1 ? '' : 's'}`}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  if (embedded) {
    return (
      <div className="flex flex-col items-center gap-3 text-center">
        <h3 className="text-body font-semibold text-navy">{title}</h3>
        {body}
      </div>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">{body}</CardContent>
    </Card>
  );
}

// Accepted header spellings per column. Compared after normalizing (lower-cased,
// non-alphanumerics stripped) so "Item Name", "item_name", and "itemname" all
// match. Real-world exports rarely use our exact `display_name`; matching the
// common synonyms is what makes the importer stupid-proof.
const COLUMN_ALIASES = {
  name: ['displayname', 'name', 'itemname', 'item', 'productname', 'product', 'description'],
  category: ['category', 'type', 'group', 'department'],
  quantity: ['quantityonhand', 'quantity', 'qty', 'onhand', 'count', 'stock'],
  reorder: [
    'targetlevel',
    'target',
    'reorderpoint',
    'reorder',
    'parlevel',
    'par',
    'minimum',
    'min',
  ],
  unit: ['unit', 'units', 'uom', 'unitofmeasure', 'measure', 'packsize', 'pack'],
  source: ['source', 'vendor', 'supplier', 'brand'],
} as const;

const normalizeHeader = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

interface ColumnMap {
  name: number;
  category: number;
  quantity: number;
  reorder: number;
  unit: number;
  source: number;
}

/**
 * Map a raw header row to column indices by matching each cell against the
 * accepted aliases. Throws a guidance-carrying error (the accepted spellings)
 * when no name column is present — the error IS the help text, shown right when
 * it's needed.
 */
function resolveColumns(rawHeader: string[], kind: 'CSV' | 'Excel'): ColumnMap {
  const norm = rawHeader.map(normalizeHeader);
  const find = (aliases: readonly string[]) => norm.findIndex((h) => aliases.includes(h));
  const name = find(COLUMN_ALIASES.name);
  if (name < 0) {
    throw new Error(
      `${kind} needs a column naming each item — add a header called \`display_name\` (or \`name\`, \`item\`, or \`product\`).`,
    );
  }
  return {
    name,
    category: find(COLUMN_ALIASES.category),
    quantity: find(COLUMN_ALIASES.quantity),
    reorder: find(COLUMN_ALIASES.reorder),
    unit: find(COLUMN_ALIASES.unit),
    source: find(COLUMN_ALIASES.source),
  };
}

/**
 * Tiny CSV parser. Handles quoted fields with embedded commas + escaped quotes.
 * No external dep — Papa Parse would be overkill for our small import sizes.
 */
function parseCsv(text: string): ParsedRow[] {
  const rows = csvRows(text);
  if (rows.length === 0) return [];
  const cols = resolveColumns(rows[0]!, 'CSV');

  const out: ParsedRow[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i]!;
    const name = (r[cols.name] ?? '').trim();
    if (!name) continue;
    const catTrim = cols.category >= 0 ? r[cols.category]?.trim() : undefined;
    const unitTrim = cols.unit >= 0 ? r[cols.unit]?.trim() : undefined;
    const sourceTrim = cols.source >= 0 ? r[cols.source]?.trim() : undefined;
    const reorderRaw = (cols.reorder >= 0 ? r[cols.reorder] : '') ?? '';
    out.push({
      display_name: name,
      category: catTrim?.length ? catTrim : undefined,
      quantity_on_hand:
        cols.quantity >= 0 ? Math.max(0, parseInt(r[cols.quantity] ?? '0', 10) || 0) : 0,
      reorder_point: reorderRaw.trim() ? parseInt(reorderRaw, 10) : undefined,
      unit: unitTrim?.length ? unitTrim : undefined,
      source: sourceTrim?.length ? sourceTrim : undefined,
    });
  }
  return out;
}

/**
 * Parse an .xlsx workbook in the browser. Reads the first sheet, lower-cases
 * the header row, and maps the same five columns the CSV path supports.
 * `exceljs` is dynamically imported so the ~600KB bundle only lands when the
 * user actually drops a spreadsheet.
 */
async function parseXlsx(file: File): Promise<ParsedRow[]> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const sheet = wb.worksheets[0];
  if (!sheet) throw new Error('Excel file has no sheets');

  const matrix: string[][] = [];
  sheet.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      while (cells.length < col - 1) cells.push('');
      cells.push(cellToString(cell.value));
    });
    matrix.push(cells);
  });

  if (matrix.length === 0) return [];
  const cols = resolveColumns(matrix[0]!, 'Excel');

  const out: ParsedRow[] = [];
  for (let i = 1; i < matrix.length; i++) {
    const r = matrix[i]!;
    const name = (r[cols.name] ?? '').trim();
    if (!name) continue;
    const catTrim = cols.category >= 0 ? r[cols.category]?.trim() : undefined;
    const unitTrim = cols.unit >= 0 ? r[cols.unit]?.trim() : undefined;
    const sourceTrim = cols.source >= 0 ? r[cols.source]?.trim() : undefined;
    const qtyRaw = (cols.quantity >= 0 ? r[cols.quantity] : '0') ?? '0';
    const reorderRaw = (cols.reorder >= 0 ? r[cols.reorder] : '') ?? '';
    out.push({
      display_name: name,
      category: catTrim?.length ? catTrim : undefined,
      quantity_on_hand: Math.max(0, parseInt(qtyRaw, 10) || 0),
      reorder_point: reorderRaw.trim() ? parseInt(reorderRaw, 10) : undefined,
      unit: unitTrim?.length ? unitTrim : undefined,
      source: sourceTrim?.length ? sourceTrim : undefined,
    });
  }
  return out;
}

/**
 * Coerce one ExcelJS cell value into a plain string. Cell.value can be
 * string, number, boolean, Date, a hyperlink object, a rich-text object, or
 * a formula result wrapper — handle each case explicitly so we never end up
 * with "[object Object]" in the parsed matrix.
 */
function cellToString(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    // Hyperlink: { text, hyperlink }
    if ('text' in v && typeof v.text === 'string') return v.text;
    // Rich-text: { richText: [{ text }] }
    if ('richText' in v && Array.isArray(v.richText)) {
      return v.richText
        .map((p: unknown) =>
          typeof p === 'object' && p !== null && 'text' in p && typeof p.text === 'string'
            ? p.text
            : '',
        )
        .join('');
    }
    // Formula result: { formula, result }
    if ('result' in v) return cellToString(v.result);
    // Error wrapper — fall through to empty.
  }
  return '';
}

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuote) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuote = false;
        }
      } else {
        cell += c;
      }
    } else {
      if (c === '"') inQuote = true;
      else if (c === ',') {
        row.push(cell);
        cell = '';
      } else if (c === '\n' || c === '\r') {
        if (cell.length || row.length) row.push(cell);
        if (row.length) rows.push(row);
        row = [];
        cell = '';
        if (c === '\r' && text[i + 1] === '\n') i++;
      } else {
        cell += c;
      }
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 0 && !(r.length === 1 && r[0] === ''));
}
