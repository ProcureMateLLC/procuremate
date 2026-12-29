'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { PurchaseReviewFlow } from '@/components/invoices/purchase-review-flow';

/** Same saved review flow used by upload; mail never needs a second ledger/UI. */
export function PurchaseReviewPanel() {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  return (
    <section className="pm-home-card" id="purchase-review">
      <h2>Invoice and receipt review</h2>
      <p>
        Review captured documents before they become purchase records. Payments and receiving stay
        separate.
      </p>
      {open ? (
        <PurchaseReviewFlow
          onCancel={() => {
            setOpen(false);
            router.refresh();
          }}
          onReceive={() => router.push('/buy?tab=receiving')}
        />
      ) : (
        <button className="pm-btn" onClick={() => setOpen(true)}>
          Review invoices and receipts
        </button>
      )}
    </section>
  );
}
