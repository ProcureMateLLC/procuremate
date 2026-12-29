'use client';

import { downloadCsv, todayStamp } from '@/lib/export/download-csv';
import { CHANGE_CSV_HEADERS } from '@/lib/history/changes-csv';

/**
 * Export the timeline rows currently on screen.
 *
 * Takes the already-filtered, already-grouped records as a prop instead of
 * re-querying, so the file can never disagree with the list — the failure mode
 * of the Activity page's export, which ignored every active filter.
 */
export function ExportChangesButton({ records }: { records: (string | number)[][] }) {
  return (
    <button
      type="button"
      className="pm-btn is-sm"
      disabled={records.length === 0}
      title={
        records.length === 0
          ? 'Nothing to export with these filters'
          : `Export these ${records.length} rows as CSV`
      }
      onClick={() => downloadCsv(`timeline-${todayStamp()}.csv`, [...CHANGE_CSV_HEADERS], records)}
    >
      Export CSV
    </button>
  );
}
