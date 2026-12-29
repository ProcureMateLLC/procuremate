import { redirect } from 'next/navigation';

/** Locations now lives inside the rooms-first Inventory screen. */
export default async function LocationsRedirect({
  searchParams,
}: {
  searchParams: Promise<{ building?: string }>;
}) {
  const { building } = await searchParams;
  redirect(
    building ? `/inventory?view=all&building=${encodeURIComponent(building)}` : '/inventory',
  );
}
