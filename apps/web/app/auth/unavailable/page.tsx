import { Button } from '@/components/ui/button';
import { SESSION_UNAVAILABLE_MESSAGE, sessionRetryPath } from '@/lib/auth/session-unavailable';

export const dynamic = 'force-dynamic';

export default async function SessionUnavailablePage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const { next } = await searchParams;
  const retry = sessionRetryPath(typeof next === 'string' ? next : undefined);
  return (
    <main className="pm-auth-screen flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm space-y-6 text-center">
        <h1 className="text-h1 font-bold text-navy">Could not connect</h1>
        <p className="text-body text-navy-60">{SESSION_UNAVAILABLE_MESSAGE}</p>
        <Button asChild className="w-full">
          <a href={retry}>Try again</a>
        </Button>
        <a
          href="mailto:support@procuremateai.com"
          className="text-body-sm text-navy underline underline-offset-4"
        >
          Email support
        </a>
      </div>
    </main>
  );
}
