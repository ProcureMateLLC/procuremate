/**
 * Client-side CSV download — one implementation for every "export what I'm
 * looking at" control.
 *
 * Exporting from the rows already on screen is deliberate. The retired Activity
 * page did it the other way — a bare <a href> to an endpoint that re-queried
 * with its own fixed last-30-days window and none of the active filters — so
 * the file silently disagreed with the list above the button. Two code paths
 * answering "which rows?" always drift; a screen-sourced export cannot.
 */

/**
 * Quote a cell, and neutralize spreadsheet formula injection (CWE-1236): a cell
 * starting with =, +, -, @ (or tab/CR) is evaluated as a formula by Excel and
 * Sheets. Item, location and person names are all user-controlled.
 */
export function escapeCsvCell(value: string | number): string {
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsvText(headers: string[], records: (string | number)[][]): string {
  return [headers, ...records].map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
}

/** Build a CSV and trigger a download. Prepends a BOM so Excel reads UTF-8. */
export function downloadCsv(
  filename: string,
  headers: string[],
  records: (string | number)[][],
): void {
  const blob = new Blob([`﻿${toCsvText(headers, records)}`], {
    type: 'text/csv;charset=utf-8;',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** `YYYY-MM-DD` for export filenames. */
export function todayStamp(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}
