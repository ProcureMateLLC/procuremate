import { Logo } from '@/components/brand/logo';

/**
 * Shown while the onboarding server component resolves the session + org.
 * Mirrors OnboardingShell's frame (the same quiet brand pattern, header logo,
 * top-aligned card) so the real flow swaps in without any layout shift.
 */
export default function OnboardingLoading() {
  return (
    <div className="brand-pattern-aqua brand-pattern-quiet relative flex min-h-screen flex-col">
      <header className="px-6 py-6 sm:px-10">
        <Logo height={28} withAi priority />
      </header>

      <main className="flex flex-1 items-start justify-center px-4 pb-16 pt-2 sm:pt-0">
        <div className="w-full max-w-3xl">
          {/* eyebrow + headline */}
          <div className="mb-6 space-y-3 text-center sm:text-left">
            <div className="mx-auto h-3 w-40 animate-pulse rounded bg-navy-10 sm:mx-0" />
            <div className="mx-auto h-9 w-72 animate-pulse rounded bg-navy-10 sm:mx-0" />
          </div>

          {/* step indicator */}
          <div className="mb-6 flex items-center justify-between">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-6 w-6 animate-pulse rounded-full bg-navy-10" />
            ))}
          </div>

          {/* card */}
          <div className="overflow-hidden rounded-xl border border-navy-10 bg-white shadow-lg">
            <div className="space-y-6 p-6 sm:p-8">
              <div className="h-4 w-56 animate-pulse rounded bg-navy-10" />
              <div className="flex flex-wrap gap-2">
                {[64, 88, 80, 72].map((w, i) => (
                  <div
                    key={i}
                    className="h-9 animate-pulse rounded-full bg-navy-10"
                    style={{ width: w }}
                  />
                ))}
              </div>
              <div className="h-11 w-full animate-pulse rounded-lg bg-navy-10" />
              <div className="flex justify-end">
                <div className="h-10 w-28 animate-pulse rounded-lg bg-navy-10" />
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
