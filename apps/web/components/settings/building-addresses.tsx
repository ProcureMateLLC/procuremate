'use client';
import { useState } from 'react';
import { ShipToForm, type ShipToDraftValues } from '@/components/locations/ship-to-form';

export interface BuildingAddressView {
  locationId: string;
  name: string;
  complete: boolean;
  preview: string | null;
  draft: ShipToDraftValues;
}

/**
 * Delivery-address management for retailer ordering, on the Purchasing settings
 * page — the same place stores are connected, so the full "set up ordering" job
 * lives in one spot. Each building expands to the shared address form.
 */
export function BuildingAddresses({ buildings }: { buildings: BuildingAddressView[] }) {
  const [openId, setOpenId] = useState<string | null>(null);

  if (buildings.length === 0) {
    return (
      <div className="pm-home-card">
        <h3 className="restock-modal-title">Delivery addresses</h3>
        <div className="restock-modal-empty">
          Add a building in Locations first — then set where its orders ship.
        </div>
      </div>
    );
  }

  return (
    <div className="pm-home-card">
      <h3 className="restock-modal-title">Delivery addresses</h3>
      <p className="text-body-sm text-ink-2">
        Where orders ship for each building. A building needs a full address before you can order to
        it.
      </p>
      <ul className="restock-store-list">
        {buildings.map((b) => {
          const open = openId === b.locationId;
          return (
            <li key={b.locationId} className="building-address-row">
              <div className="restock-store-row">
                <div className="restock-store-main">
                  <div className="restock-store-name">{b.name}</div>
                  <div className="restock-store-meta">
                    {b.complete ? (b.preview ?? 'Address set') : 'Needs a delivery address'}
                  </div>
                </div>
                <button
                  type="button"
                  className="pm-btn"
                  onClick={() => setOpenId(open ? null : b.locationId)}
                >
                  {open ? 'Close' : b.complete ? 'Edit' : 'Add address'}
                </button>
              </div>
              {open ? (
                <div className="restock-shipto-editor">
                  <ShipToForm
                    buildingId={b.locationId}
                    buildingName={b.name}
                    initial={b.draft}
                    onSaved={() => setOpenId(null)}
                  />
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
