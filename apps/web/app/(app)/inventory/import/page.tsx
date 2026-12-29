import { requireSession } from '@/lib/auth/session';
import { CsvImporter } from '@/components/inventory/csv-importer';

export default async function ImportInventoryPage() {
  const session = await requireSession();
  if (session.role === 'staff') {
    return (
      <div className="max-w-xl py-8">
        <p className="text-body-sm text-ink-2">
          You need manager or owner access to import inventory.
        </p>
      </div>
    );
  }
  return (
    <div className="max-w-2xl space-y-4">
      <div>
        <h2 className="text-h1 font-bold text-ink">Import inventory from CSV</h2>
        <p className="text-body-sm text-ink-2">
          Upload a spreadsheet of items. Existing items match by name and add to the count; new
          items are created.
        </p>
      </div>
      <CsvImporter />
    </div>
  );
}
