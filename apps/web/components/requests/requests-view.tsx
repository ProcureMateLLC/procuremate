'use client';

import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';
import { RequestsLedger } from './requests-ledger';
import { useRequestPost } from './use-request-post';
import type { HubRunGroup, HubRunRequestLine } from '@/lib/requests/hub-run';

/**
 * Wires the approver ledger to the server (PM-346).
 *
 * What people have asked you for. Asking someone yourself is the topbar's
 * `RequestComposeLauncher` — the two halves of the same job, split so the ask can
 * be a first-class action rather than a footnote under the queue.
 *
 * The routes below (approve/deny/buy-instead) are the signed-in approver actions from
 * #411; each re-checks the hub's stock and the request's state server-side.
 *
 * `router.refresh()` after every decision rather than local optimistic state: the
 * hub's stock is what decides whether the *next* row can be approved, so a stale
 * client would happily offer a box that just left. Correct counts beat a snappier
 * list.
 */
export function RequestsView({ groups }: { groups: HubRunGroup[] }) {
  const toast = useToast();
  const router = useRouter();
  const post = useRequestPost();

  if (groups.length === 0) return null;

  return (
    <RequestsLedger
      groups={groups}
      onApprove={async (requestIds) => {
        if (!(await post('/api/requests/approve', { requestIds }))) return;
        toast.success(
          requestIds.length === 1 ? 'Approved' : `Approved ${requestIds.length}`,
          'It’s on the pick list now.',
        );
        router.refresh();
      }}
      onDeny={async (requestId, reason) => {
        if (!(await post('/api/requests/deny', { requestId, reason }))) return;
        toast.success('Denied', 'They’ll see your reason.');
        router.refresh();
      }}
      onBuyInstead={async (line: HubRunRequestLine) => {
        const ok = await post('/api/requests/buy-instead', {
          requestId: line.requestId,
          canonicalItemId: line.productKey,
          quantity: line.requestedQuantity,
        });
        if (!ok) return;
        toast.success('Added to Restock', `${line.productName} for ${line.toRoomName}.`);
        router.refresh();
      }}
    />
  );
}
