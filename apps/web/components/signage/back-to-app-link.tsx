import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';

/**
 * The way out of the printable /notice page. In a browser "Print notice" opens
 * a new tab, but ProcureMate Desktop routes that same-origin link into its main
 * window, which has no visible back control on Windows — so /notice replaced
 * the camera page with a dead end. A plain link to Camera settings works in
 * both, and never sends anyone to another site the way a history "back" could
 * from a pasted or bookmarked /notice URL. Hidden when printing, so the poster
 * prints alone.
 */
export function BackToAppLink() {
  return (
    <Link
      href="/settings/cameras"
      className="mb-6 inline-flex items-center gap-1.5 text-body-sm font-semibold text-navy hover:underline print:hidden"
    >
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      Back to ProcureMate
    </Link>
  );
}
