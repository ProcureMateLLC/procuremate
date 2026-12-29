import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

export default async function ReceivingPage({
  searchParams,
}: {
  searchParams: Promise<{ add?: string; mode?: string }>;
}) {
  const params = await searchParams;
  const query = new URLSearchParams({ tab: 'receiving' });
  if (params.add) query.set('add', params.add);
  if (params.mode) query.set('mode', params.mode);
  redirect(`/buy?${query.toString()}`);
}
