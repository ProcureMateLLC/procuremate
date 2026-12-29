'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronLeft } from 'lucide-react';

/**
 * A back link that returns to wherever the person came from (the room, a
 * filtered list, the Restock board) instead of one fixed page. Falls back to
 * `fallbackHref` when there is no in-app history (a deep link or a fresh tab).
 */
export function HistoryBackLink({ fallbackHref, label }: { fallbackHref: string; label: string }) {
  const router = useRouter();
  return (
    <Link
      href={fallbackHref}
      className="pm-back-link"
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        if (typeof window === 'undefined' || window.history.length <= 1) return;
        event.preventDefault();
        router.back();
      }}
    >
      <ChevronLeft size={16} aria-hidden="true" />
      {label}
    </Link>
  );
}
