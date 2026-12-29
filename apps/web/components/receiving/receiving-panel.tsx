import { Package } from 'lucide-react';
import Link from 'next/link';
import { EmptyState } from '@/components/ui/empty-state';
import { AddItemSheet } from '@/components/inventory/add-item-sheet';
import { CheckInList } from '@/components/receiving/check-in-list';
import { ReceivingStockList } from '@/components/receiving/receiving-stock-list';
import type {
  DeliveryToCheckIn,
  PlaceRoomOption,
  ReceivingStockItem,
} from '@/lib/receiving/deliveries-load';

interface Props {
  deliveries: DeliveryToCheckIn[];
  receivingStock: ReceivingStockItem[];
  rooms: PlaceRoomOption[];
  receivingRoom: { id: string; name: string } | null;
  add?: string;
  mode?: string;
  canReviewPurchases?: boolean;
}

/** The Restock "On the way" stage: receive committed orders and place staged stock. */
export function ReceivingPanel({
  deliveries,
  receivingStock,
  rooms,
  receivingRoom,
  add,
  mode,
  canReviewPurchases = false,
}: Props) {
  const nothingToDo = deliveries.length === 0 && receivingStock.length === 0;
  const lockedRoom = receivingRoom ?? undefined;

  return (
    <>
      {canReviewPurchases && (
        <div className="purchase-review-actions">
          <Link href="/buy?tab=receiving&add=1&mode=purchase-review" className="pm-btn">
            Review purchase or resume a saved invoice
          </Link>
        </div>
      )}
      {nothingToDo ? (
        <EmptyState
          icon={<Package size={26} strokeWidth={1.75} />}
          title="You're all caught up"
          description="No deliveries waiting. When something arrives, check it in here and place it where it belongs."
          action={<CheckInList deliveries={deliveries} />}
        />
      ) : (
        <>
          <div className="pm-seclab" style={{ margin: '0 0 10px' }}>
            <h2>Deliveries to check in</h2>
          </div>
          <section className="pm-home-card">
            <CheckInList deliveries={deliveries} />
          </section>

          {receivingStock.length > 0 ? (
            <>
              <div className="pm-seclab" style={{ margin: '18px 0 4px' }}>
                <h2>In Receiving</h2>
              </div>
              <div className="pm-type-callout text-ink-2" style={{ margin: '0 0 10px' }}>
                Stock that arrived and is waiting here. Place it into a room whenever you&apos;re
                ready — or leave it.
              </div>
              <section className="pm-home-card">
                <ReceivingStockList items={receivingStock} rooms={rooms} />
              </section>
            </>
          ) : null}
        </>
      )}

      {add === '1' ? (
        <AddItemSheet
          initialMode={mode === 'invoice' || mode === 'purchase-review' ? 'invoice' : undefined}
          initialPurchaseReview={mode === 'purchase-review'}
          canReviewPurchases={canReviewPurchases}
          lockedRoom={lockedRoom}
          returnHref="/buy?tab=receiving"
        />
      ) : null}
    </>
  );
}
