'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { Camera, Maximize2, Plus } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { localVideoProblem } from '@/lib/cameras/camera-hub';
import type { CameraLiveFrame } from '@/lib/platform';
import {
  CameraLiveActivityPill,
  useCameraFeedPaused,
  useCameraLiveActivity,
  useLocalCameraVideo,
} from './camera-live-activity';
import { ConfirmClipNoticeButton } from './confirm-clip-notice-button';
import { WatchedAreaEditor, type WatchedAreaBox } from './watched-area-editor';
import { ResumeMonitoringButton } from './resume-monitoring-button';

type ViewState = 'opening' | 'live' | 'offline' | 'unavailable' | 'desktop' | 'browser' | 'hidden';
/**
 * What the tile shows: the viewer's own state, unless an admin paused the camera or
 * it waits for its clip OK.
 */
type Display = ViewState | 'paused' | 'consent';
type LiveFrame = Extract<CameraLiveFrame, { state: 'live' }>;
type Capability = 'frames' | 'desktop' | 'browser' | 'unknown';

const LIVE_FRAME_INTERVAL_MS = 125;
const RECOVERY_INTERVAL_MS = 1_000;
// Desktop answers within 5 s; past this the native read or the decode is stuck.
const REQUEST_TIMEOUT_MS = 8_000;

/**
 * The status pill (and the room page's heading). Only a decoded fresh picture says
 * Live, and only an admin pause says Paused: a hidden tab is "Live view paused".
 */
const STATUS_LABEL: Record<Display, string> = {
  live: 'Live',
  opening: 'Connecting',
  offline: 'Interrupted',
  hidden: 'Live view paused',
  paused: 'Paused',
  consent: 'Needs your OK',
  unavailable: 'Not live here',
  desktop: 'Not live here',
  browser: 'Not live here',
};

// Desktop capabilities never change while the page is open.
const staticSubscription = () => () => undefined;
function liveCapability(): Capability {
  const api = window.electronAPI;
  if (api?.getCameraLiveFrame) return 'frames';
  return api ? 'desktop' : 'browser';
}
function subscribeVisibility(onChange: () => void) {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}

/** One viewer for Cameras and room detail. No cloud snapshots or localhost fetches. */
export function CameraLiveView({
  cameraId,
  label,
  canManage,
  room,
  variant = 'card',
  homeTile = false,
  hideHeading = false,
  editAreaHref,
  showAddCamera = false,
  paused = false,
  clipConsentNeeded = false,
}: {
  cameraId: string;
  label: string;
  canManage: boolean;
  room?: { id: string; name: string };
  variant?: 'card' | 'thumbnail';
  /** Render the camera's assigned room on the live Home tile, not only its footer. */
  homeTile?: boolean;
  /** The containing workspace already names this camera. */
  hideHeading?: boolean;
  /** Watched-area setup action supplied by the camera workspace. */
  editAreaHref?: string;
  showAddCamera?: boolean;
  /** The camera hub says an admin paused this camera's monitoring. */
  paused?: boolean;
  /**
   * The camera's clip OK is missing or older than the current notice. A paused camera
   * asks for it on resume (`ResumeMonitoringButton`); an active one is held, so its
   * tile asks for it directly instead of blaming this computer.
   */
  clipConsentNeeded?: boolean;
}) {
  const expandButton = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLElement>(null);
  const [state, setState] = useState<ViewState>('opening');
  const [frame, setFrame] = useState<LiveFrame | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [areaBox, setAreaBox] = useState<WatchedAreaBox | null>(null);
  const [editingFrame, setEditingFrame] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [openingSetup, setOpeningSetup] = useState(false);
  const [setupError, setSetupError] = useState(false);
  const capability = useSyncExternalStore(
    staticSubscription,
    liveCapability,
    (): Capability => 'unknown',
  );
  const hidden = useSyncExternalStore(
    subscribeVisibility,
    () => document.hidden,
    () => false,
  );
  // A new camera or a retry starts clean. Reset during render, not in the effect.
  const session = `${cameraId}:${retry}`;
  const [shownSession, setShownSession] = useState(session);
  if (shownSession !== session) {
    setShownSession(session);
    setFrame(null);
    setState('opening');
  }
  const local = useLocalCameraVideo(cameraId);
  // Desktop answers "unavailable" while its runtime restarts or its access check fails.
  // For a camera this computer monitors, that is an interruption, not another computer.
  const settled: ViewState = state === 'unavailable' && local.video ? 'offline' : state;
  const view: ViewState =
    capability === 'desktop' || capability === 'browser' ? capability : hidden ? 'hidden' : settled;
  const activity = useCameraLiveActivity(cameraId, view);
  // An admin pause outranks the viewer: the Desktop bridge answers `unavailable` for a
  // paused camera while the hub and the model pill say Paused. Once the live activity
  // feed answers, it decides, so a page left open follows a resume or pause made
  // elsewhere. Until then (and in a plain browser, where no feed runs) the camera row
  // the page loaded with decides.
  const feedAnswer = useCameraFeedPaused(cameraId);
  const feedPaused = view !== 'hidden' ? feedAnswer : null;
  const adminPaused = feedPaused ?? paused;
  // An active camera without its clip OK gets no configuration, so Desktop answers
  // `unavailable` for it. Say what holds it back, not "open the other computer".
  // The row's `clipConsentNeeded` counts only while the row and the feed agree the
  // camera is not paused: a network camera cannot resume without a current OK, so a
  // feed that says resumed while the row still says paused means the OK was just
  // recorded, and the tile must not flash "Needs your OK" before the page refreshes.
  const consentHeld = clipConsentNeeded && !adminPaused && !paused;
  const display: Display = adminPaused ? 'paused' : consentHeld ? 'consent' : view;
  const shownFrame = adminPaused || consentHeld ? null : frame;

  useEffect(
    () => window.electronAPI?.onCameraLiveReset?.(() => setRetry((value) => value + 1)),
    [],
  );

  useEffect(() => {
    const getFrame = window.electronAPI?.getCameraLiveFrame;
    if (!getFrame) return;

    let disposed = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    // Numbers the one request this viewer waits on; a reply to any other is ignored.
    let request = 0;
    let waiting = false;
    const clearPicture = (nextState: ViewState) => {
      setFrame(null);
      setState(nextState);
      clearTimeout(expiryTimer);
    };
    const schedule = (ms: number) => {
      clearTimeout(pollTimer);
      if (!disposed && !document.hidden) pollTimer = setTimeout(() => void poll(), ms);
    };

    async function poll() {
      if (disposed || waiting || document.hidden) return;
      waiting = true;
      const current = ++request;
      const abandoned = () => disposed || current !== request;
      let nextPollMs = RECOVERY_INTERVAL_MS;
      let picture: HTMLImageElement | undefined;
      // A hung native read or decode must never leave an old picture labeled live,
      // and must never stop polling: give up on it and try again at the recovery pace.
      requestTimer = setTimeout(() => {
        request += 1;
        waiting = false;
        // Ends a hung decode so each abandoned attempt releases its picture.
        if (picture) picture.src = '';
        clearPicture('offline');
        schedule(RECOVERY_INTERVAL_MS);
      }, REQUEST_TIMEOUT_MS);
      try {
        const next = await getFrame!(cameraId);
        if (abandoned()) return;
        if (document.hidden) {
          clearPicture('hidden');
          return;
        }
        if (next.cameraId !== cameraId) {
          clearPicture('unavailable');
          return;
        }
        if (next.state !== 'live') {
          clearPicture(next.state === 'starting' ? 'opening' : next.state);
          return;
        }
        const age = Date.now() - Date.parse(next.capturedAt);
        if (
          !Number.isFinite(age) ||
          age < -1_000 ||
          age >= 5_000 ||
          !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(next.dataUrl)
        ) {
          clearPicture('offline');
          return;
        }
        // Decode before replacing the picture. Keep the request in flight through
        // decoding so a slow display cannot queue up old frames behind new ones.
        picture = new Image();
        picture.src = next.dataUrl;
        await picture.decode();
        if (abandoned()) return;
        if (document.hidden) {
          clearPicture('hidden');
          return;
        }
        const decodedAge = Date.now() - Date.parse(next.capturedAt);
        if (decodedAge < -1_000 || decodedAge >= 5_000) {
          clearPicture('offline');
          return;
        }
        clearTimeout(expiryTimer);
        setFrame(next);
        // The badge becomes Live only after the browser decodes the JPEG.
        expiryTimer = setTimeout(() => clearPicture('offline'), 5_000 - Math.max(0, decodedAge));
        // Read the existing monitor's newest frame promptly, without another
        // camera reader or overlapping requests. Recovery keeps its slower pace.
        nextPollMs = LIVE_FRAME_INTERVAL_MS;
      } catch {
        if (!abandoned()) clearPicture('offline');
      } finally {
        // An abandoned request already scheduled its replacement.
        if (current === request) {
          clearTimeout(requestTimer);
          waiting = false;
          schedule(nextPollMs);
        }
      }
    }

    function visibilityChanged() {
      clearTimeout(pollTimer);
      clearPicture(document.hidden ? 'hidden' : 'opening');
      if (!document.hidden) void poll();
    }
    void poll();
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      disposed = true;
      clearTimeout(pollTimer);
      clearTimeout(expiryTimer);
      clearTimeout(requestTimer);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [cameraId, retry]);

  async function openSetup() {
    setOpeningSetup(true);
    setSetupError(false);
    try {
      await window.electronAPI?.openCameraSetup();
    } catch {
      setSetupError(true);
    } finally {
      setOpeningSetup(false);
    }
  }

  // Without a picture, say whether the camera's video stopped or only this picture did.
  const videoProblem = localVideoProblem(local.video);
  const copy: Record<Display, { title: string; detail: string }> = {
    paused: {
      title: 'Camera paused',
      detail: 'Monitoring is paused for this camera, so it is not watching the shelf.',
    },
    consent: {
      title: 'Needs your OK',
      detail:
        'An owner or manager needs to confirm the camera notice before this camera watches the shelf.',
    },
    opening: {
      title: 'Opening live view…',
      detail: 'Waiting for a fresh picture from this camera.',
    },
    live: { title: 'Live', detail: 'Live view from this computer.' },
    offline: videoProblem
      ? { title: videoProblem.label, detail: videoProblem.message }
      : {
          title: 'Live view interrupted',
          detail:
            local.current && local.video
              ? 'The camera is still sending video to this computer. The picture comes back on its own.'
              : 'Trying again automatically. If this lasts, check the camera’s power and connection.',
        },
    unavailable: {
      title: 'Live view unavailable here',
      detail: 'Open ProcureMate on the computer connected to this camera.',
    },
    desktop: {
      title: 'Live view opens in camera setup',
      detail: 'This Desktop version shows camera pictures in the setup screen.',
    },
    browser: {
      title: 'View on the facility computer',
      detail: 'Open ProcureMate Desktop where this camera is connected to see its live view.',
    },
    hidden: { title: 'Live view paused', detail: 'Come back to this tab to see a fresh picture.' },
  };

  const thumbnail = variant === 'thumbnail';
  const pillClass = [
    'pm-pill',
    display === 'live'
      ? 'is-pos'
      : display === 'offline' || display === 'paused' || display === 'consent'
        ? 'is-warn'
        : '',
  ]
    .filter(Boolean)
    .join(' ');
  const statusLabel = STATUS_LABEL[display];

  function picture(clickable = false, addCamera = false) {
    if (editingFrame)
      return (
        <WatchedAreaEditor
          cameraId={cameraId}
          box={areaBox}
          setBox={setAreaBox}
          imageUrl={editingFrame}
          onDone={() => setEditingFrame(null)}
        />
      );
    return (
      <div
        className={[
          'cam-live-picture',
          'ph-no-capture',
          'sentry-block',
          addCamera ? 'has-add-camera' : '',
          homeTile && !shownFrame ? 'is-frameless' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {shownFrame ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={shownFrame.dataUrl}
            alt={`Live view of ${label}`}
            onLoad={() => setState('live')}
            onError={() => {
              setFrame(null);
              setState('offline');
            }}
          />
        ) : (
          <div className="cam-live-empty">
            <Camera size={30} aria-hidden="true" />
            <p className="cam-live-title" role="status">
              {copy[display].title}
            </p>
            <p>{copy[display].detail}</p>
            {display === 'paused' ? (
              canManage ? (
                <ResumeMonitoringButton cameraId={cameraId} clipConsentNeeded={clipConsentNeeded} />
              ) : (
                <p>Ask an admin to resume monitoring.</p>
              )
            ) : display === 'consent' ? (
              canManage ? (
                <ConfirmClipNoticeButton cameraId={cameraId} label={label} />
              ) : (
                <p>Ask an owner or manager to confirm the camera notice on the Cameras page.</p>
              )
            ) : display === 'desktop' && canManage ? (
              <button
                type="button"
                className="pm-btn"
                disabled={openingSetup}
                onClick={() => void openSetup()}
              >
                {openingSetup ? 'Opening camera setup…' : 'Open camera setup'}
              </button>
            ) : display === 'browser' ? (
              <Link href="/desktop" className="pm-btn">
                Get ProcureMate Desktop
              </Link>
            ) : display === 'offline' ? (
              <button
                type="button"
                className="pm-btn"
                onClick={() => setRetry((value) => value + 1)}
              >
                Try again
              </button>
            ) : null}
            {display === 'desktop' && !canManage ? <p>Ask an admin to open camera setup.</p> : null}
            {setupError ? <p role="alert">Could not open camera setup. Try again.</p> : null}
          </div>
        )}
        {/* Home tiles keep their status and full view before the first picture arrives. */}
        {clickable && (shownFrame || homeTile) ? (
          <>
            <span className="cam-live-thumbnail-status">
              <span className={pillClass}>{statusLabel}</span>
            </span>
            <button
              type="button"
              className="cam-live-thumbnail-trigger"
              ref={expandButton}
              onClick={() => setExpanded(true)}
              aria-label={`Enlarge ${label} live view`}
            >
              <span className="cam-live-thumbnail-expand">
                <Maximize2 size={18} aria-hidden="true" />
              </span>
            </button>
          </>
        ) : null}
        {homeTile ? (
          // One bottom row: the room on the left in every state, the model's activity
          // on the right, sharing the width. Without a picture, `is-frameless` keeps the
          // message clear of it. The second line is the camera's saved name, never an
          // invented area.
          <div className="cam-live-overlay-row">
            <div className="cam-live-location" title={room?.name ?? label}>
              <span className="cam-live-location-room">{room?.name ?? label}</span>
              {room && label !== room.name ? (
                <span className="cam-live-location-area">{label}</span>
              ) : null}
            </div>
            {capability === 'frames' ? <CameraLiveActivityPill activity={activity} /> : null}
          </div>
        ) : capability === 'frames' ? (
          <CameraLiveActivityPill activity={activity} />
        ) : null}
        {addCamera ? (
          <Link
            href="/camera/connect"
            className="cam-live-add"
            aria-label="Add camera"
            title="Add camera"
          >
            <Plus size={22} strokeWidth={1.8} aria-hidden="true" />
          </Link>
        ) : null}
      </div>
    );
  }

  return (
    <section
      ref={card}
      tabIndex={-1}
      className={['cam-live-card', thumbnail ? 'is-thumbnail' : '', homeTile ? 'is-home-tile' : '']
        .filter(Boolean)
        .join(' ')}
      aria-label={`${label} live view`}
    >
      {!thumbnail && !hideHeading && (
        <div className="cam-live-heading">
          <h3>{label}</h3>
          <span className={pillClass}>{statusLabel}</span>
        </div>
      )}
      {(thumbnail || !expanded) && picture(thumbnail, showAddCamera && canManage)}
      <div className="cam-live-footer">
        {thumbnail && !homeTile ? <h3>{label}</h3> : null}
        {room ? (
          <Link href={`/locations/${room.id}`} className="pm-teal-link">
            View room
          </Link>
        ) : (
          <Link href="/camera" className="pm-teal-link">
            All cameras
          </Link>
        )}
        {editAreaHref && canManage && !shownFrame && !editingFrame ? (
          <Link href={editAreaHref} className="pm-btn is-ghost">
            Edit watched area
          </Link>
        ) : editAreaHref && canManage ? (
          <button
            type="button"
            className="pm-btn is-ghost"
            disabled={!shownFrame || Boolean(editingFrame)}
            onClick={() => {
              if (shownFrame) {
                setAreaBox(null);
                setEditingFrame(shownFrame.dataUrl);
              }
            }}
          >
            Edit watched area
          </button>
        ) : null}
        {!thumbnail && shownFrame && !expanded ? (
          <button
            type="button"
            className="pm-btn is-ghost"
            ref={expandButton}
            onClick={() => setExpanded(true)}
            aria-label={`Enlarge ${label} live view`}
          >
            <Maximize2 size={16} aria-hidden="true" /> Enlarge
          </button>
        ) : null}
      </div>
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          className="cam-live-dialog"
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (expandButton.current ?? card.current)?.focus();
          }}
        >
          <DialogTitle>{label} · Live view</DialogTitle>
          {picture()}
        </DialogContent>
      </Dialog>
    </section>
  );
}
