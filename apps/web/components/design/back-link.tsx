import Link from 'next/link';
import { ChevronLeft } from 'lucide-react';

export { HistoryBackLink } from './history-back-link';

/**
 * The one back link, shown above a page title. It replaced five spellings
 * (`.pm-back-link`, `.cam-page-back`, `.cam-back-link`, `.rep-back` and a
 * bordered "Back to inventory" button).
 */
export function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className="pm-back-link">
      <ChevronLeft size={16} aria-hidden="true" />
      {label}
    </Link>
  );
}
