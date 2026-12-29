'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { RequestCompose, type ComposeSource } from './request-compose';
import { useRequestPost } from './use-request-post';
import type { UsualItem } from '@/lib/requests/usuals';

/**
 * The way in to making a request, as a page-header action (PM-340).
 *
 * Self-contained — button and modal in one — so the button can sit in the
 * `PageHeader` actions next to the title while the sheet it opens still lives with it. You
 * are the approver or the asker depending on the day, so asking gets a first-class
 * action, not a footnote under the queue.
 *
 * Disabled with a reason rather than hidden: with no building to ask on behalf of, the
 * button stays put and says why, because a control that silently isn't there is its own
 * small dead end. Posts to `/api/requests` (PM-361), which reuses the guest ask writer.
 *
 * `autoOpen` is how Home's "Make a request" action lands: the queue and the ask
 * are two different jobs, so the KPI card goes to the list and the action opens
 * the sheet, instead of both dropping the user on the same page.
 */
export function RequestComposeLauncher({
  usuals,
  catalog,
  sources,
  defaultSourceId,
  autoOpen = false,
}: {
  usuals: UsualItem[];
  /** Full product list for "Something else…" search. */
  catalog?: UsualItem[];
  /** Buildings you can ask on behalf of — your own, or any satellite. */
  sources: ComposeSource[];
  defaultSourceId?: string;
  /** Arrived here to ask, not to read the queue — open the sheet on mount. */
  autoOpen?: boolean;
}) {
  const toast = useToast();
  const router = useRouter();
  const post = useRequestPost();
  const [composing, setComposing] = useState(autoOpen);

  const canRequest = sources.length > 0;

  return (
    <>
      <button
        type="button"
        className="pm-btn is-primary"
        disabled={!canRequest}
        title={canRequest ? undefined : 'Add a building you can request stock for first.'}
        onClick={() => setComposing(true)}
      >
        Make a request
      </button>

      {composing && (
        <RequestCompose
          usuals={usuals}
          catalog={catalog}
          sources={sources}
          defaultSourceId={defaultSourceId}
          onClose={() => setComposing(false)}
          onSend={async (req) => {
            const res = await post('/api/requests', req);
            if (!res) return;
            setComposing(false);
            // Tell the truth about what actually landed. The route is lenient — a line not
            // stocked in a scannable room of that building is skipped, not sent — so toasting
            // the basket size would claim requests that never happened.
            const requested = typeof res.requested === 'number' ? res.requested : req.items.length;
            const skippedLines = Array.isArray(res.skipped) ? res.skipped : [];
            const skipped = skippedLines.length;
            if (skipped > 0) {
              const names = skippedLines
                .map((line) =>
                  line &&
                  typeof line === 'object' &&
                  'productName' in line &&
                  typeof line.productName === 'string'
                    ? line.productName
                    : null,
                )
                .filter((name): name is string => Boolean(name));
              const detail =
                names.length > 0
                  ? `Skipped: ${names.join(', ')}. Add ${names.length === 1 ? 'it' : 'them'} to a scannable room first.`
                  : `${skipped} ${skipped === 1 ? 'item isn’t' : 'items aren’t'} stocked there yet, so ${skipped === 1 ? 'it was' : 'they were'} skipped.`;
              toast.warning(`${requested} of ${requested + skipped} sent`, detail);
            } else if (res.noteSaved === false) {
              toast.success(
                requested > 1 ? `${requested} requests sent` : 'Request sent',
                'Your note couldn’t be attached, but the request is on its way.',
              );
            } else {
              toast.success(
                requested > 1 ? `${requested} requests sent` : 'Request sent',
                'They’ll get back to you.',
              );
            }
            router.refresh();
          }}
        />
      )}
    </>
  );
}
