import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowUpRight, ClipboardList, FileText, History, Package } from 'lucide-react';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { getNavStats } from '@/lib/data/nav-stats';
import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { loadPilotActivity, type PilotCount } from '@/lib/pilot/activity-load';

export const dynamic = 'force-dynamic';

/**
 * Pilot acceptance screen, separate from paid Reports and camera scorecards.
 * All numbers are from this signed-in organization's RLS-scoped records.
 * A missing count is marked unavailable rather than displayed as zero.
 */
export default async function PilotPage() {
  const session = await requireSession();
  if (!canAdminister(session.role)) redirect('/dashboard');

  const sb = await createClient();
  const [nav, activity] = await Promise.all([
    getNavStats(),
    loadPilotActivity(sb, session.organizationId),
  ]);
  const tracked: PilotCount = {
    value: nav.totalItemsKnown ? nav.totalItems : null,
    label: 'Tracked stock rows',
    explanation:
      'Active inventory records in rooms. The same product stocked in multiple rooms counts more than once.',
    href: '/inventory',
  };
  const period = new Date(activity.since).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 px-4 pb-10 pt-6">
      <PageHeader
        back={<BackLink href="/dashboard" label="Home" />}
        title="Pilot activity"
        subtitle="A factual snapshot of what your team has recorded in ProcureMate."
      />

      <div className="rounded-xl border border-input bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-foreground">Activity overview</h2>
          <span className="text-xs text-muted-foreground">
            Last 30 days, since {period} · live database counts
          </span>
        </div>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <ActivityCard count={tracked} icon={<Package size={20} aria-hidden />} />
          <ActivityCard
            count={activity.inventoryMovements}
            icon={<History size={20} aria-hidden />}
          />
          <ActivityCard
            count={activity.invoiceDocuments}
            icon={<FileText size={20} aria-hidden />}
          />
          <ActivityCard
            count={activity.requestLines}
            icon={<ClipboardList size={20} aria-hidden />}
          />
        </div>
        <p className="mt-4 text-xs text-muted-foreground">
          Tracked stock rows is a current snapshot. The other three counts cover the past 30 days. A
          failed data read shows &quot;Unavailable&quot;, never zero.
        </p>
      </div>

      <section className="space-y-3 rounded-xl border border-input bg-card p-4">
        <h2 className="text-base font-semibold text-foreground">What to prove with your pilot</h2>
        <p className="text-sm text-muted-foreground">
          Record your starting inventory, enter real stock movements, capture deliveries, and review
          replenishment decisions. Use these links to inspect the source records before sharing any
          results.
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <WorkLink href="/inventory" label="Inspect stock" detail="Counts by item and room" />
          <WorkLink
            href="/receiving"
            label="Check deliveries"
            detail="Invoice and receiving history"
          />
          <WorkLink
            href="/buy"
            label="Review Restock"
            detail="Purchase or transfer recommendations"
          />
        </div>
      </section>

      <section className="space-y-2 rounded-xl border border-input bg-card p-4">
        <h2 className="text-base font-semibold text-foreground">Savings are not estimated yet</h2>
        <p className="text-sm text-muted-foreground">
          These are observed activity counts, not hours saved, orders completed, consumption totals,
          or dollars saved. To claim ROI, collect a documented before-and-after baseline for manual
          inventory time, errors, stockouts, and actual purchasing costs.
        </p>
      </section>
    </div>
  );
}

function ActivityCard({ count, icon }: { count: PilotCount; icon: React.ReactNode }) {
  return (
    <Link
      href={count.href}
      className="block rounded-lg border border-input bg-muted/30 p-4 transition-colors hover:bg-muted/60"
    >
      <div className="flex items-center justify-between text-muted-foreground">
        {icon}
        <ArrowUpRight size={16} aria-hidden />
      </div>
      <p className="mt-3 text-3xl font-semibold tabular-nums text-foreground">
        {count.value === null ? (
          <span className="text-base font-medium">Unavailable</span>
        ) : (
          count.value.toLocaleString('en-US')
        )}
      </p>
      <h3 className="mt-1 text-sm font-semibold text-foreground">{count.label}</h3>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{count.explanation}</p>
    </Link>
  );
}

function WorkLink({ href, label, detail }: { href: string; label: string; detail: string }) {
  return (
    <Link
      href={href}
      className="flex items-center justify-between rounded-lg border border-input p-3 hover:bg-muted/40"
    >
      <span>
        <span className="block text-sm font-semibold text-foreground">{label}</span>
        <span className="block text-xs text-muted-foreground">{detail}</span>
      </span>
      <ArrowUpRight size={16} className="text-muted-foreground" aria-hidden />
    </Link>
  );
}
