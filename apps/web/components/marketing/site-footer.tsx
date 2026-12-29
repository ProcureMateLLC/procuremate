import Link from 'next/link';
import { Logo } from '@/components/brand/logo';

/**
 * Minimal marketing footer. Two-column layout: brand blurb + legal links.
 * No solutions / about / customers nav — those pages no longer exist.
 */
export function SiteFooter() {
  const year = new Date().getFullYear();
  return (
    <footer className="border-t border-border bg-white">
      <div className="container py-12">
        <div className="flex flex-col gap-8 md:flex-row md:items-end md:justify-between">
          <div className="max-w-md">
            {/* Same wordmark asset as the header (already priority-loaded). Marking
                it priority too silences next/image's LCP warning, which fires when
                the hero's FadeIn briefly hides the real (text) LCP at first paint. */}
            <Logo height={32} withAi priority />
            <p className="mt-4 text-body-sm text-navy-70">
              Reviewable shelf changes, fewer surprises, clear next actions.
            </p>
          </div>
          <nav className="flex flex-wrap items-center gap-x-6 gap-y-2 text-body-sm font-medium text-navy-70">
            <Link href="/desktop" className="hover:text-navy">
              Desktop app
            </Link>
            <Link href="/readme" className="hover:text-navy">
              Read me
            </Link>
            <Link href="/privacy" className="hover:text-navy">
              Privacy
            </Link>
            <Link href="/terms" className="hover:text-navy">
              Terms
            </Link>
            <Link href="/billing-terms" className="hover:text-navy">
              Billing
            </Link>
            <Link href="/login" className="hover:text-navy">
              Web sign in
            </Link>
          </nav>
        </div>
        <p className="mt-10 border-t border-border pt-6 text-tiny font-medium uppercase tracking-[0.2em] text-navy-50">
          © {year} ProcureMate, Inc.
        </p>
      </div>
    </footer>
  );
}
