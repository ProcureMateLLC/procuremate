'use client';

/**
 * Renders the last-scan time as an exact local timestamp. Client-rendered so the
 * time is in the viewer's timezone (the page is server-rendered in UTC).
 * suppressHydrationWarning silences the expected server/client text difference.
 * The Buy topbar renders it only once a scan has found an answer.
 */
export function ScannedLabel({ iso }: { iso: string }) {
  const d = new Date(iso);
  const date = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return <span suppressHydrationWarning>{`scanned ${date} at ${time}`}</span>;
}
