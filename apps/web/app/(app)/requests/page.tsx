import { Inbox } from 'lucide-react';
import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/design/page-header';
import { RequestsView } from '@/components/requests/requests-view';
import { PickListView } from '@/components/requests/pick-list-view';
import { RequestComposeLauncher } from '@/components/requests/request-compose-launcher';
import type { ComposeSource } from '@/components/requests/request-compose';
import { buildDemoRequests } from '@/lib/requests/demo';
import { loadHubRun, type HubRunViewer } from '@/lib/requests/hub-run-load';
import { loadPickList } from '@/lib/requests/pick-list-load';
import { loadRequestComposeSeed } from '@/lib/requests/compose-load';
import type { HubRunGroup } from '@/lib/requests/hub-run';
import type { PickGroup } from '@/lib/requests/pick-list';
import type { UsualItem } from '@/lib/requests/usuals';

export const dynamic = 'force-dynamic';

/**
 * Requests — what the satellites have asked the hub for, and how you ask (PM-340).
 *
 * Sits first under Act, above Restock: a satellite asking for stock we already
 * own is always cheaper than buying it, so it comes before the buy board.
 *
 * Both jobs live here because they are two halves of the same thing — you are the
 * approver or the asker depending on the day.
 *
 * Live over the real stock_requests table: the hub run (loadHubRun) and the compose
 * seed (loadRequestComposeSeed) — so an empty queue is genuinely "everyone's stocked"
 * and the launcher pre-fills from real history. When an org has no satellite building to
 * ask for, `sources` is empty and the launcher disables itself with a reason.
 *
 * `?demo=1` swaps in fabricated fixtures so the flow can be shown populated — for a
 * demo or dogfooding — without seeding rows. It is off everywhere else, so a real org's
 * queue stays true. See `lib/requests/demo.ts`.
 */
export default async function RequestsPage({
  searchParams,
}: {
  searchParams: Promise<{ demo?: string; compose?: string }>;
}) {
  const session = await requireSession();
  const { demo, compose: composeParam } = await searchParams;

  // Live: the hub run over real stock_requests (loadHubRun) and the signed-in compose
  // seed — what this user can ask for, and where (loadRequestComposeSeed, PM-361). Both
  // read the same authed client. `?demo=1` swaps in fabricated fixtures so the flow can
  // be shown populated without seeding the table.
  const seed = demo === '1' ? buildDemoRequests() : null;
  const supabase = seed ? null : await createClient();
  // The inbox is narrowed to what's addressed to this viewer or their building
  // (PM-363). Resolve their home building first; a viewer with none sees the whole
  // org, unchanged.
  let viewer: HubRunViewer | undefined;
  if (supabase) {
    const { data: me } = await supabase
      .from('users')
      .select('home_location_id')
      .eq('id', session.userId)
      .maybeSingle();
    viewer = { userId: session.userId, homeLocationId: me?.home_location_id ?? null };
  }
  const [live, compose, pick] = supabase
    ? await Promise.all([
        loadHubRun(supabase, session.organizationId, viewer),
        loadRequestComposeSeed(supabase, session.organizationId, session.userId),
        loadPickList(supabase, session.organizationId, viewer),
      ])
    : [null, null, null];
  const groups: HubRunGroup[] = seed?.groups ?? live?.groups ?? [];
  const pickGroups: PickGroup[] = pick ?? [];
  const usuals: UsualItem[] = seed?.usuals ?? compose?.usuals ?? [];
  const catalog: UsualItem[] = compose?.catalog ?? usuals;
  const sources: ComposeSource[] = seed?.sources ?? compose?.sources ?? [];
  const defaultSourceId: string | undefined = seed?.defaultSourceId ?? compose?.defaultSourceId;

  const waiting = groups.reduce((n, g) => n + g.waiting, 0);

  return (
    <>
      <PageHeader
        title="Requests"
        subtitle={
          waiting === 0
            ? 'Nothing waiting on you.'
            : `${groups.length} ${groups.length === 1 ? 'building is' : 'buildings are'} waiting on you.`
        }
        actions={
          <RequestComposeLauncher
            usuals={usuals}
            catalog={catalog}
            sources={sources}
            defaultSourceId={defaultSourceId}
            autoOpen={composeParam === '1'}
          />
        }
      />

      {groups.length === 0 && (
        /* An empty queue is the reward, not a blank page: a list that counts down
           to zero can't be farmed, because nobody controls how many asks come in
           (PM-340). So this reads as done, not as missing. */
        <EmptyState
          icon={<Inbox className="h-6 w-6" />}
          title="Everyone's stocked"
          description="Nobody is waiting on you. When someone requests stock, it lands here."
        />
      )}

      <RequestsView groups={groups} />

      {/* The pick list (PM-347): what's approved and leaving the hub. Below the inbox
          because deciding comes before packing — you approve, then you send. */}
      <PickListView groups={pickGroups} />
    </>
  );
}
