import { notFound } from 'next/navigation';
import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { listLocations } from '@/lib/locations/reads';
import { EditItemSheet } from './edit-item-sheet';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Edit item — ProcureMate',
};

export default async function EditItemPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireSession();
  const { id } = await params;
  const supabase = await createClient();

  const [{ data: item }, locations] = await Promise.all([
    supabase
      .from('inventory_items')
      .select(
        'id, display_name, category, reorder_point, unit, primary_vendor, brand, unit_cost, room_id, quantity_on_hand, canonical_items(unit_of_measure)',
      )
      .eq('id', id)
      .eq('organization_id', session.organizationId)
      .maybeSingle(),
    listLocations(supabase, session.organizationId),
  ]);

  if (!item) notFound();

  return (
    <EditItemSheet
      itemId={item.id}
      initial={{
        displayName: item.display_name,
        category: (item.category ?? 'other').toLowerCase(),
        locationId: item.room_id ?? '',
        reorderPoint: item.reorder_point ?? null,
        // The room's own unit as saved, null included. Defaulting it here made
        // every save write a unit nobody chose; the sheet shows the product's
        // unit for a blank one instead.
        unit: item.unit ?? null,
        canonicalUnit: item.canonical_items?.unit_of_measure ?? null,
        primaryVendor: item.primary_vendor ?? '',
        brand: item.brand ?? '',
        unitCost: item.unit_cost ?? null,
        quantityOnHand: item.quantity_on_hand ?? 0,
      }}
      locations={locations.map((l) => ({ id: l.id, name: l.name }))}
    />
  );
}
