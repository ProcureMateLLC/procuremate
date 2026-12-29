import { requireSession } from '@/lib/auth/session';
import { AddItemSheet } from '@/components/inventory/add-item-sheet';

export default async function NewInventoryPage() {
  await requireSession();
  return <AddItemSheet />;
}
