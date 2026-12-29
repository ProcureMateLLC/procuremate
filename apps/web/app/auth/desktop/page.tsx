import type { Metadata } from 'next';
import Link from 'next/link';
import { Logo } from '@/components/brand/logo';
import { desktopOAuthReturnUrl } from '@/lib/auth/desktop-oauth';
import { DesktopReturn } from './return';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Return to ProcureMate',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default async function DesktopAuthPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const values = await searchParams;
  const params = new URLSearchParams();
  for (const key of ['desktop_state', 'code', 'error', 'error_description']) {
    const value = values[key];
    if (typeof value === 'string') params.set(key, value);
  }
  const target = desktopOAuthReturnUrl(params);
  return (
    <main className="flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm space-y-6 text-center">
        <div className="flex justify-center">
          <Logo height={34} withAi />
        </div>
        <h1 className="text-h1 font-bold text-navy">Return to ProcureMate</h1>
        {target ? (
          <DesktopReturn target={target} />
        ) : (
          <>
            <p className="text-body text-navy-60">
              This sign-in link is incomplete. Open ProcureMate and try signing in again.
            </p>
            <Link href="/login" className="font-medium text-navy underline">
              Back to sign in
            </Link>
          </>
        )}
      </div>
    </main>
  );
}
