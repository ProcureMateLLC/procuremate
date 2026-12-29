'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useToast } from '@/components/ui/toast';

export interface ShipToDraftValues {
  shipToName: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  state: string;
  postalCode: string;
  phone: string;
}

const EMPTY: ShipToDraftValues = {
  shipToName: '',
  addressLine1: '',
  addressLine2: '',
  city: '',
  state: '',
  postalCode: '',
  phone: '',
};

/**
 * Edits a building's delivery address (the ship-to for retailer orders). Used
 * both in Locations and inline at checkout, so a user is never sent hunting for
 * where to add an address. Required fields mirror the ordering API contract:
 * line1, city, state, postal code, phone (line2 optional; name falls back to the
 * building name).
 */
export function ShipToForm({
  buildingId,
  buildingName,
  initial = EMPTY,
  onSaved,
}: {
  buildingId: string;
  buildingName: string;
  initial?: ShipToDraftValues;
  onSaved?: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [v, setV] = useState<ShipToDraftValues>(initial);
  const [busy, setBusy] = useState(false);

  const set = (k: keyof ShipToDraftValues) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setV((prev) => ({ ...prev, [k]: e.target.value }));

  const missing =
    !v.addressLine1.trim() ||
    !v.city.trim() ||
    !v.state.trim() ||
    !v.postalCode.trim() ||
    !v.phone.trim();

  const save = async () => {
    if (missing || busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/buildings/${buildingId}/ship-to`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(v),
      });
      const json = (await res.json()) as { ok: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        toast.error(json.error?.message ?? 'Could not save the address.');
        return;
      }
      toast.success('Delivery address saved');
      router.refresh();
      onSaved?.();
    } catch {
      toast.error('Network problem saving the address. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shipto-form">
      <input
        className="restock-shipto-select"
        placeholder={`Ship-to name (default: ${buildingName})`}
        value={v.shipToName}
        onChange={set('shipToName')}
        aria-label="Ship-to name"
      />
      <input
        className="restock-shipto-select"
        placeholder="Street address"
        value={v.addressLine1}
        onChange={set('addressLine1')}
        aria-label="Street address"
      />
      <input
        className="restock-shipto-select"
        placeholder="Apt / suite / unit (optional)"
        value={v.addressLine2}
        onChange={set('addressLine2')}
        aria-label="Address line 2"
      />
      <div className="shipto-form-row">
        <input
          className="restock-shipto-select"
          placeholder="City"
          value={v.city}
          onChange={set('city')}
          aria-label="City"
        />
        <input
          className="restock-shipto-select"
          placeholder="State"
          value={v.state}
          onChange={set('state')}
          aria-label="State"
          maxLength={20}
        />
        <input
          className="restock-shipto-select"
          placeholder="ZIP"
          value={v.postalCode}
          onChange={set('postalCode')}
          aria-label="Postal code"
          maxLength={20}
        />
      </div>
      <input
        className="restock-shipto-select"
        placeholder="Phone (for the carrier)"
        value={v.phone}
        onChange={set('phone')}
        aria-label="Phone"
        inputMode="tel"
      />
      <button
        type="button"
        className="restock-add-btn is-aqua"
        disabled={missing || busy}
        onClick={() => void save()}
      >
        {busy ? 'Saving…' : 'Save delivery address'}
      </button>
    </div>
  );
}
