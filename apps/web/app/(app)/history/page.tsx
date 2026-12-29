import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

export default async function HistoryRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const v of value) sp.append(key, v);
    } else if (value !== undefined) {
      sp.set(key, value);
    }
  }
  redirect(sp.size > 0 ? `/timeline?${sp.toString()}` : '/timeline');
}
