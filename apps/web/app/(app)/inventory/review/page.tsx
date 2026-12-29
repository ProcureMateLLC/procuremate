import Link from 'next/link';
import { cameraReadSnapshot } from '@/lib/cameras/read-snapshot';
import { requireSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import {
  getPendingDetectionsForOrg,
  getPendingInferenceReviewPageForOrg,
  getPendingInferenceReviewPageOf,
  listInventoryCategories,
  listLiveInventoryRows,
  reviewCardItemOf,
} from '@/lib/inventory/reads';
import { listLocations } from '@/lib/locations/reads';
import { isReservedRoomName } from '@/lib/locations/reserved';
import { AgentDetectionsPanel } from '@/components/inventory/agent-detections-panel';
import { AddItemSheet } from '@/components/inventory/add-item-sheet';
import { NeedsReviewModal } from '@/components/inventory/needs-review-modal';
import { CameraInventoryRefresh } from '@/components/camera/camera-inventory-refresh';
import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { isUuid } from '@/lib/api/is-uuid';
import { loadAutonomousMode } from '@/lib/cameras/autonomous-mode-load';
import { AUTONOMOUS_MODE_REVIEW_HEADER } from '@/lib/cameras/autonomous-mode';

export const dynamic = 'force-dynamic';

/**
 * Camera review — its own queue, its own URL.
 *
 * It used to be a `?tab=` mode of the Inventory page, which meant a page about
 * what you HAVE also had to be the place you audited what a camera THOUGHT it
 * saw. Those are two different jobs: one is stock, the other is verifying a
 * machine's guess before it is allowed to touch stock. Separating them keeps
 * Inventory a record and gives the queue room to be a queue.
 *
 * `/inventory?tab=needs_review` still redirects here, so every camera panel,
 * bell notification, push route and email that ever linked to the old tab keeps
 * landing in the right place.
 */
export default async function CameraReviewPage(props: {
  searchParams: Promise<{
    reviewPage?: string;
    review?: string;
    detectionIndex?: string;
    add?: string;
    reviewRoom?: string;
    reviewResult?: string;
    camera?: string;
    /** A waiting reading to open, wherever it sits in the queue (`reviewReadingHref`). */
    reading?: string;
  }>;
}) {
  const params = await props.searchParams;
  const session = await requireSession();
  const supabase = await createClient();
  // A camera row links straight to its own questions. Ignore a malformed id
  // before it reaches Postgres' UUID parser — an edited URL should degrade to
  // the whole queue, not break the page.
  const reviewCameraId = params.camera && isUuid(params.camera) ? params.camera : null;
  // The question that sent the reviewer to add an item; the add sheet returns
  // to it. Only a real id is written back into a link.
  const reviewResultId =
    params.reviewResult && isUuid(params.reviewResult) ? params.reviewResult : null;
  // A link to one card (the item page's Count now, PM-621) opens the page that
  // card is on. A card no longer waiting, or one this read cannot place, is
  // said so, and no other card is opened in its place.
  const linkedReadingId = params.reading && isUuid(params.reading) ? params.reading : null;
  const linked = linkedReadingId
    ? await getPendingInferenceReviewPageOf(
        supabase,
        session.organizationId,
        linkedReadingId,
        reviewCameraId ?? undefined,
      )
    : null;
  const linkedPage = typeof linked === 'object' && linked !== null ? linked.page : null;

  const [locations, reviewPage, webcamReviews, autonomousMode] = await Promise.all([
    listLocations(supabase, session.organizationId),
    getPendingInferenceReviewPageForOrg(
      supabase,
      session.organizationId,
      linkedPage ?? Number(params.reviewPage ?? 1),
      reviewCameraId ?? undefined,
    ),
    getPendingDetectionsForOrg(supabase, session.organizationId, reviewCameraId ?? undefined),
    loadAutonomousMode(supabase, session.organizationId),
  ]);
  // A failed read says nothing about the mode; the header keeps its usual words.
  const countsUpdateAutomatically = autonomousMode?.enabled === true;

  // Only what this page shows: the rooms its questions ask about (every live
  // item in each, so an answer is never cut off by a response cap), the items
  // with webcam photos waiting, and the org's categories while adding an item.
  const answerRoomIds = [
    ...new Set(
      reviewPage.reviews.flatMap((review) => (review.roomId === null ? [] : [review.roomId])),
    ),
  ];
  const [answerRows, webcamRows, categoryOptions] = await Promise.all([
    listLiveInventoryRows(supabase, session.organizationId, { roomIds: answerRoomIds }),
    listLiveInventoryRows(supabase, session.organizationId, { ids: Object.keys(webcamReviews) }),
    params.add === '1'
      ? listInventoryCategories(supabase, session.organizationId)
      : Promise.resolve([]),
  ]);
  const roomNames = new Map(locations.map((room) => [room.id, room.name] as const));
  const roomNameOf = (roomId: string | null) => (roomId ? (roomNames.get(roomId) ?? null) : null);
  const answerItems = answerRows
    .map((row) => ({
      // The unit the count is in, as the camera gate reads it; the phone's card
      // reads its items through the same mapper.
      ...reviewCardItemOf(row),
      roomId: row.room_id,
      roomName: roomNameOf(row.room_id),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const webcamItems = [...webcamRows].sort((a, b) =>
    (a.display_name ?? '').localeCompare(b.display_name ?? ''),
  );
  // Mark this completed server read so reconnect waits for a fresh RSC payload.
  const snapshotAt = cameraReadSnapshot();

  return (
    <>
      <CameraInventoryRefresh snapshotAt={snapshotAt} />
      <PageHeader
        back={<BackLink href="/inventory" label="Inventory" />}
        title="Review changes"
        subtitle={
          reviewPage.readFailed
            ? 'Camera changes could not load.'
            : reviewPage.total === 0 && webcamItems.length === 0
              ? 'Nothing waiting — the camera has not seen anything it needs you for.'
              : countsUpdateAutomatically
                ? AUTONOMOUS_MODE_REVIEW_HEADER
                : 'Oldest first. Check what changed on your shelves, then confirm the right count.'
        }
      />

      {params.review ? (
        <NeedsReviewModal itemId={params.review} detectionIndex={params.detectionIndex} />
      ) : null}

      {params.add === '1' ? (
        <AddItemSheet
          categoryOptions={categoryOptions}
          lockedRoom={
            params.reviewRoom
              ? locations
                  .filter((room) => !isReservedRoomName(room.name))
                  .map((room) => ({ id: room.id, name: room.name }))
                  .find((room) => room.id === params.reviewRoom)
              : undefined
          }
          returnHref={`/inventory/review?reviewPage=${reviewPage.page}${
            reviewCameraId ? `&camera=${encodeURIComponent(reviewCameraId)}` : ''
          }${reviewResultId ? `#camera-review-${reviewResultId}` : ''}`}
        />
      ) : null}

      {webcamItems.length > 0 ? (
        <section
          className="pm-home-card inv-camera-review mb-[18px]"
          aria-labelledby="webcam-review-title"
        >
          <div className="inv-camera-review-head">
            <div>
              <h3 id="webcam-review-title">Camera photos to review</h3>
              <p>Check each photo before updating stock.</p>
            </div>
          </div>
          {webcamItems.map((item) => {
            const roomName = roomNameOf(item.room_id);
            const count = webcamReviews[item.id]?.length ?? 0;
            const query = new URLSearchParams({
              review: item.id,
              detectionIndex: '0',
              reviewPage: String(reviewPage.page),
            });
            if (reviewCameraId) query.set('camera', reviewCameraId);
            return (
              <div key={item.id} className="pm-home-row">
                <div className="min-w-0 flex-1">
                  <strong>{item.display_name ?? 'Item'}</strong>
                  <p className="inv-camera-review-summary-meta">
                    {roomName ? `${roomName} · ` : ''}
                    {count} {count === 1 ? 'change' : 'changes'} waiting
                  </p>
                </div>
                <Link
                  className="pm-btn is-primary"
                  href={`/inventory/review?${query.toString()}`}
                  aria-label={`Review ${item.display_name ?? 'item'}`}
                >
                  Review
                </Link>
              </div>
            );
          })}
        </section>
      ) : null}

      {linked === 'not_waiting' && !reviewPage.readFailed ? (
        <section className="pm-home-card mb-[18px]" role="status">
          <h3>That change is no longer waiting</h3>
          <p>Someone already answered it, or it was cleared. Nothing else was opened.</p>
        </section>
      ) : linked === 'unknown' && !reviewPage.readFailed ? (
        <section className="pm-home-card mb-[18px]" role="status">
          <h3>Couldn’t find that change on this page</h3>
          <p>It may still be waiting. Nothing else was opened.</p>
        </section>
      ) : null}

      {reviewPage.readFailed ? (
        <section className="pm-home-card mb-[18px]" role="alert">
          <h3>Camera changes could not load</h3>
          <p>Nothing was changed. Reload this page in a minute.</p>
          <Link
            className="pm-btn is-primary"
            href={`/inventory/review${
              reviewCameraId ? `?camera=${encodeURIComponent(reviewCameraId)}` : ''
            }`}
          >
            Reload
          </Link>
        </section>
      ) : reviewPage.total > 0 || webcamItems.length === 0 ? (
        <AgentDetectionsPanel
          reviews={reviewPage.reviews}
          page={reviewPage.page}
          pageSize={reviewPage.pageSize}
          total={reviewPage.total}
          autoApplyEnabled={countsUpdateAutomatically}
          cameras={reviewPage.cameras}
          mayHaveMore={reviewPage.mayHaveMore}
          hasNextPage={reviewPage.hasNextPage}
          cameraId={reviewCameraId}
          items={answerItems}
        />
      ) : null}
    </>
  );
}
