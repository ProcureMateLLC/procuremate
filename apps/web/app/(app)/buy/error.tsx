'use client';

import { useEffect } from 'react';
import * as Sentry from '@sentry/nextjs';
import Link from 'next/link';
import { PageHeader } from '@/components/design/page-header';

export default function RestockError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);
  return (
    <section className="pm-home-card rep-spend-section" role="alert">
      <PageHeader title="Restock could not load" />
      <p>
        Stock and purchasing information is unavailable. Your saved cart is kept. Retry this view to
        continue.
      </p>
      <button type="button" className="pm-btn" onClick={reset}>
        Retry Restock
      </button>{' '}
      <Link className="pm-btn is-ghost" href="/inventory">
        View inventory
      </Link>
    </section>
  );
}
