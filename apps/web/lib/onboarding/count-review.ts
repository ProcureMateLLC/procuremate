/**
 * The tag a review row carries before its opening count is confirmed
 * (PM-639). A count a shelf photo filled in is a starting point, not a
 * confirmed count — a photo sees the front row, not the stock behind it — so
 * it stays tagged until the person edits it. These marks live on screen only;
 * nothing here is sent to the server.
 */
export interface CountReviewRow {
  name: string;
  quantity: number | null;
  unit: string;
  countSource?: 'photo';
  countConfidence?: 'high' | 'low';
}

const UNKNOWN_NAME = /unknown|unidentified/i;

export function countReviewTag(row: CountReviewRow): string | null {
  if (!row.quantity || !row.unit.trim() || UNKNOWN_NAME.test(row.name)) return 'Needs review';
  if (row.countSource !== 'photo') return null;
  return row.countConfidence === 'low'
    ? 'Count uncertain — check it'
    : 'Count from photo — check it';
}

/** The same row once a person has set its count themselves. */
export function clearPhotoCount<T extends CountReviewRow>(row: T): T {
  const next = { ...row };
  delete next.countSource;
  delete next.countConfidence;
  return next;
}
