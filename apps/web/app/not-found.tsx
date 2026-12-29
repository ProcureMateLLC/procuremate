import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { SiteHeader } from '@/components/marketing/site-header';
import { SiteFooter } from '@/components/marketing/site-footer';

export const metadata = { title: '404 — ProcureMate' };

/**
 * Branded 404. Per spec §6.3 brand patterns appear on the 404 page.
 */
export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <SiteHeader />

      <section className="relative flex flex-1 items-center justify-center overflow-hidden">
        <div aria-hidden="true" className="brand-pattern-aqua absolute inset-0 opacity-60" />
        <div className="container relative max-w-2xl py-24 text-center">
          <p className="text-tiny font-semibold uppercase tracking-[0.2em] text-aqua">Error 404</p>
          <h1 className="mt-4 text-[80px] font-black leading-none tracking-tight text-navy md:text-[140px]">
            Not <span className="text-aqua">found.</span>
          </h1>
          <p className="mx-auto mt-6 max-w-md text-body-lg text-navy-70">
            That page moved, retired, or never existed. The supply room is still being watched —
            this corner of the internet just isn&apos;t.
          </p>
          <div className="mt-10 flex flex-wrap items-center justify-center gap-3">
            <Button asChild size="lg" className="px-8">
              <Link href="/">Back home →</Link>
            </Button>
            <Button asChild size="lg" variant="secondary" className="px-8">
              <Link href="/pricing">See pricing</Link>
            </Button>
          </div>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}
