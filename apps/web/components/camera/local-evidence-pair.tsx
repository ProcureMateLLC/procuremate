'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Camera } from 'lucide-react';
import { hasCameraEvidenceBridge, type CameraEvidencePair } from '@/lib/platform';
import { LocalEvidenceLink } from '@/components/camera/local-evidence-link';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

type View = CameraEvidencePair | { state: 'loading' };

/** Keep pairs already on screen; load the rest again. */
const keepShownPictures = (views: View[]): View[] =>
  views.map((view) => (view.state === 'ready' ? view : { state: 'loading' }));

const staticSubscription = () => () => {
  /* a loaded window never gains or loses the Desktop bridge */
};

/**
 * A camera event's saved before and after pictures, kept on the facility
 * computer. A Desktop window with the `camera:evidence` bridge (1.1.62+) reads
 * them and shows them here. A plain browser and an older Desktop show what the
 * card has always shown: the picture slots and the button that opens the
 * pictures on the facility computer.
 */
export function LocalEvidencePair({
  agentId,
  requestId,
  pairs,
  returnTo,
}: {
  agentId: string;
  requestId: string;
  pairs: number;
  returnTo?: string;
}) {
  // The server and the first paint answer "no bridge", so neither starts a
  // picture it cannot load; a Desktop window with the bridge switches after.
  const bridge = useSyncExternalStore(staticSubscription, hasCameraEvidenceBridge, () => false);
  if (!bridge) {
    return (
      <FacilityComputerEvidence
        agentId={agentId}
        requestId={requestId}
        pairs={pairs}
        returnTo={returnTo}
      />
    );
  }
  return <InlineEvidence agentId={agentId} requestId={requestId} />;
}

function FacilityComputerEvidence({
  agentId,
  requestId,
  pairs,
  returnTo,
}: {
  agentId: string;
  requestId: string;
  pairs: number;
  returnTo?: string;
}) {
  return (
    <>
      <div className="inv-review-evidence-pair" aria-label="Before and after evidence">
        {['Before', 'After'].map((label) => (
          <figure key={label}>
            <div className="inv-review-evidence-slot">
              <Camera size={30} aria-hidden="true" />
              <p>Open the saved images on the facility computer.</p>
            </div>
            <figcaption>{label}</figcaption>
          </figure>
        ))}
      </div>
      <LocalEvidenceLink
        agentId={agentId}
        requestId={requestId}
        pairs={pairs}
        returnTo={returnTo}
      />
    </>
  );
}

/** Only the selected event mounts. Load its saved pairs in order, without a view picker. */
function InlineEvidence({ agentId, requestId }: { agentId: string; requestId: string }) {
  const [retry, setRetry] = useState(0);
  const [views, setViews] = useState<View[]>([{ state: 'loading' }]);
  // A new event starts clean. Reset during render, not in the effect.
  const event = `${agentId}/${requestId}`;
  const [shownEvent, setShownEvent] = useState(event);
  if (shownEvent !== event) {
    setShownEvent(event);
    setViews([{ state: 'loading' }]);
  }
  // What the next read starts from: it re-reads only the pairs not on screen.
  const shownViews = useRef(views);
  useEffect(() => {
    shownViews.current = views;
  });
  // Desktop resets whenever picture access may have changed (helper restart,
  // workspace switch, the picture gate opening or closing). Pictures already
  // on screen, and an open enlargement, stay; the rest load again.
  useEffect(
    () =>
      window.electronAPI?.onCameraLiveReset?.(() => {
        setViews(keepShownPictures);
        setRetry((value) => value + 1);
      }),
    [],
  );
  // "Try loading pictures again" goes away while its reads run, so focus waits
  // on the picture group and returns to the button if a read fails again.
  const pictureGroup = useRef<HTMLDivElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const focusRetryIfFailed = useRef(false);
  useEffect(() => {
    if (!focusRetryIfFailed.current || views.some((view) => view.state === 'loading')) return;
    focusRetryIfFailed.current = false;
    retryButton.current?.focus();
  }, [views]);
  useEffect(() => {
    const desktop = window.electronAPI;
    const getEvidence = desktop?.getCameraEvidence;
    // LocalEvidencePair mounts this only with the bridge.
    if (!desktop || !getEvidence) return;
    const read = (index: number) => getEvidence.call(desktop, agentId, requestId, index);
    const known = shownViews.current;
    const shown = (index: number) => known[index]?.state === 'ready';
    let active = true;
    const timer = setTimeout(() => {
      active = false;
      setViews((current) =>
        current.map((view) => (view.state === 'loading' ? { state: 'unavailable' } : view)),
      );
    }, 65_000);
    void (async () => {
      try {
        let count = known.length;
        if (!shown(0)) {
          const first = await read(0);
          if (!active) return;
          count = first.state === 'ready' ? Math.min(4, first.pairs) : 1;
          setViews((current) => [
            first,
            ...Array.from({ length: count - 1 }, (_, offset): View => {
              const view = current[offset + 1];
              return view?.state === 'ready' ? view : { state: 'loading' };
            }),
          ]);
        }
        for (let index = 1; index < count && active; index++) {
          if (shown(index)) continue;
          let result: CameraEvidencePair;
          try {
            result = await read(index);
          } catch {
            result = { state: 'unavailable' };
          }
          if (active)
            setViews((current) => current.map((view, pair) => (pair === index ? result : view)));
        }
      } catch {
        if (active)
          setViews((current) =>
            current.map((view) => (view.state === 'ready' ? view : { state: 'unavailable' })),
          );
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [agentId, requestId, retry]);

  return (
    <div
      ref={pictureGroup}
      // Camera pictures stay out of analytics autocapture and session replay.
      className="inv-review-evidence-group ph-no-capture sentry-block"
      role="group"
      aria-label="Saved before and after pictures"
      aria-busy={views.some((view) => view.state === 'loading')}
      tabIndex={-1}
    >
      {views.map((view, index) => (
        <div key={index}>
          <div className="inv-review-evidence-pair" aria-label="Before and after evidence">
            {(['Before', 'After'] as const).map((label) => (
              <figure key={label}>
                {view.state === 'ready' ? (
                  <EvidencePicture
                    label={label}
                    index={index}
                    source={label === 'Before' ? view.before : view.after}
                  />
                ) : (
                  <div className="inv-review-evidence-slot">
                    <Camera size={30} aria-hidden="true" />
                  </div>
                )}
                <figcaption>
                  {label}
                  {views.length > 1 ? ` · ${index + 1}` : ''}
                </figcaption>
              </figure>
            ))}
          </div>
          {view.state !== 'ready' ? (
            <p role="status" className="inv-review-evidence-status">
              {pictureMessage(view.state)}
            </p>
          ) : null}
        </div>
      ))}
      {views.some((view) => view.state === 'missing' || view.state === 'unavailable') ? (
        <button
          ref={retryButton}
          type="button"
          className="pm-btn"
          onClick={() => {
            pictureGroup.current?.focus();
            focusRetryIfFailed.current = true;
            setViews(keepShownPictures);
            setRetry((value) => value + 1);
          }}
        >
          Try loading pictures again
        </button>
      ) : null}
      <p className="inv-review-evidence-note">
        Click a picture to enlarge it. Saved on the recording computer for up to 7 days; older
        pictures may be removed sooner. Check the shelf if the pictures do not settle the count.
      </p>
    </div>
  );
}

function EvidencePicture({
  label,
  index,
  source,
}: {
  label: string;
  index: number;
  source: string;
}) {
  const [failed, setFailed] = useState(false);
  if (failed)
    return (
      <div className="inv-review-evidence-slot">
        <p role="status">This picture could not display. Reopen this change to try again.</p>
      </div>
    );
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          className="inv-review-picture-button ph-no-capture sentry-block"
          aria-label={`Enlarge ${label.toLowerCase()} picture ${index + 1}`}
        >
          {/* Authorized local image data; no separate navigation or image request. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={source}
            alt={`${label} the camera event, saved view ${index + 1}`}
            onError={() => setFailed(true)}
          />
        </button>
      </DialogTrigger>
      {/* Portaled outside the group above, so it carries the opt-out itself. */}
      <DialogContent
        className="inv-review-zoom ph-no-capture sentry-block"
        aria-describedby={undefined}
      >
        <DialogTitle>{label} the camera event</DialogTitle>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          className="inv-review-enlarged-picture"
          src={source}
          alt={`${label} the camera event, enlarged view ${index + 1}`}
          onError={() => setFailed(true)}
        />
      </DialogContent>
    </Dialog>
  );
}

function pictureMessage(state: Exclude<View['state'], 'ready'>): string {
  switch (state) {
    case 'loading':
      return 'Loading saved pictures…';
    case 'missing':
      return 'These pictures are no longer available. They may have expired or been removed.';
    case 'unavailable':
      return 'Could not load pictures. Check that this is the recording computer and its camera helper is running, then try again.';
  }
}
