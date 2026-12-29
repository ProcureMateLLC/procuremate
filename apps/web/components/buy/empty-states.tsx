'use client';
import { navigateRestockView } from '@/lib/buy/restock-query';
import Link from 'next/link';
import { EmptyState } from '@/components/ui/empty-state';

export function NoSearchMatches({ query, href = '?filter=all' }: { query: string; href?: string }) {
  return (
    <EmptyState
      title={`No items match “${query}”`}
      description="Try a different search, or clear it to see everything."
      action={
        <Link onClick={navigateRestockView} href={href} className="pm-btn" scroll={false}>
          Show all items
        </Link>
      }
    />
  );
}

export function NoUrgencyMatches({
  urgency,
  href = '?filter=all',
}: {
  urgency: string;
  href?: string;
}) {
  return (
    <EmptyState
      title={
        urgency === 'reorder'
          ? 'No restock items in this view'
          : 'No out-of-stock items in this view'
      }
      description="Browse all items if you want to stock up ahead of time."
      action={
        <Link onClick={navigateRestockView} href={href} className="pm-btn" scroll={false}>
          Show all items
        </Link>
      }
    />
  );
}
