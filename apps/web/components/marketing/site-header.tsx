import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Logo } from '@/components/brand/logo';

/**
 * Marketing-site header — minimal nav, modern feel (Cluely / Grapevine
 * style). Sticky, translucent on scroll.
 */
export function SiteHeader() {
  return (
    <header className="sticky top-0 z-30 border-b border-border/80 bg-white/80 backdrop-blur-md">
      <div className="container flex h-16 items-center justify-between gap-3 sm:gap-4">
        <Link href="/" aria-label="ProcureMate home" className="flex min-w-0 shrink items-center">
          <Logo height={28} iconOnly className="h-7 w-auto sm:hidden" />
          <Logo priority height={28} withAi className="hidden h-7 w-auto sm:block" />
        </Link>
        <div className="flex items-center gap-3">
          <Button asChild size="sm">
            <Link href="/signup">Start free trial →</Link>
          </Button>
        </div>
      </div>
    </header>
  );
}
