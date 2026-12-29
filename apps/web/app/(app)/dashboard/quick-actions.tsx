'use client';

import Link from 'next/link';
import { I } from '@/components/design/icons';

/**
 * Home quick actions — flat shortcut buttons rendered inline in the Home action
 * row. The caller owns the wrapper (`.pm-home-actions`) so these sit in the same
 * centered row after the aqua QR-codes launcher. Add inventory opens the
 * add-by-hand sheet; Make a request opens the ask sheet directly (the Open
 * requests card is what shows the queue); Receive delivery opens the intake
 * queue; Upload invoice opens Argus straight into its attach flow
 * (`MateSearchBar` listens for `pm:mate-attach`) so the invoice is read inline.
 */
export function QuickActions() {
  return (
    <>
      <Link href="/inventory?add=1" className="pm-btn">
        {I.box}
        <span>Add inventory</span>
      </Link>
      <Link href="/requests?compose=1" className="pm-btn">
        {I.send}
        <span>Make a request</span>
      </Link>
      <Link href="/receiving" className="pm-btn">
        {I.inbox}
        <span>Receive delivery</span>
      </Link>
      <button
        type="button"
        className="pm-btn"
        onClick={() => window.dispatchEvent(new Event('pm:mate-attach'))}
      >
        {I.invoice}
        <span>Upload invoice</span>
      </button>
    </>
  );
}
