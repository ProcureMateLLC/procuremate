/** Shared date-window helpers for the Reports IO layer (hub + detail loaders). Pure. */

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export function daysAgo(n: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function firstOfMonth(monthsBack: number): Date {
  const d = new Date();
  d.setMonth(d.getMonth() - monthsBack);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Index of a date within a 6-month window starting at `start` (0–5), or -1 if outside. */
export function monthIndex(dt: Date, start: Date): number {
  const idx = (dt.getFullYear() - start.getFullYear()) * 12 + (dt.getMonth() - start.getMonth());
  return idx >= 0 && idx < 6 ? idx : -1;
}

/** Short month labels for a 6-month window starting at `start`, oldest→newest. */
export function monthLabels(start: Date): string[] {
  return Array.from({ length: 6 }, (_, i) => {
    const d = new Date(start);
    d.setMonth(start.getMonth() + i);
    return MONTH_NAMES[d.getMonth()]!;
  });
}
