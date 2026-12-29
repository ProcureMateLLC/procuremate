'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  cameraLiveActivitySchema,
  LIVE_ACTIVITY_CAMERA_LIMIT,
  LIVE_ACTIVITY_STALE_MS,
  liveActivityPollMs,
  nextLiveActivityDisplay,
  reviewNoticeSignature,
  type CameraLiveActivity,
  type LiveActivityDisplay,
  type LiveActivityEvent,
} from '@/lib/cameras/live-activity';
import { localVideoProblem } from '@/lib/cameras/camera-hub';
import type { CameraHelperStatus } from '@/lib/platform';
import { useDesktopWindowShown } from '@/components/desktop/use-desktop-window-shown';

const responseSchema = z.object({ ok: z.literal(true), data: cameraLiveActivitySchema }).strict();
const LIVE_ACTIVITY_QUERY = 'camera-live-activity';
/** The bell's list (`AppTopstrip`): ['notifications', scope]. */
const NOTIFICATIONS_QUERY = 'notifications';
/**
 * The feed and the bell nudge each other; within this long after one nudge, or after
 * the feed's own answer, a bell change is that nudge's echo and reads nothing more.
 */
const BELL_ECHO_MS = 2_000;
/** A 429 is the person's request budget, not the camera: keep the last answer. */
class LiveActivityRateLimited extends Error {}

/**
 * After a camera is paused or resumed, read every visible tile's activity again now.
 * Waiting for the next 5 s poll left a resumed camera saying Paused, with Resume still
 * offered, after "Monitoring resumed".
 *
 * Pass the change that just succeeded and it is written into the cached feed first.
 * A tile takes the feed's answer over the row its page loaded with, and a refetch
 * that fails keeps the old data, so without this one failed read after "Monitoring
 * paused" left the tile on the camera's old state.
 */
export function refreshCameraLiveActivity(
  client: QueryClient,
  change?: { cameraId: string; paused: boolean },
): Promise<void> {
  if (change) {
    client.setQueriesData<CameraLiveActivity>({ queryKey: [LIVE_ACTIVITY_QUERY] }, (data) =>
      data
        ? {
            ...data,
            cameras: data.cameras.map((camera) =>
              camera.cameraId !== change.cameraId
                ? camera
                : change.paused
                  ? { ...camera, state: 'paused', events: [] }
                  : // Not "watching" yet: only the next read can say the model is.
                    {
                      ...camera,
                      state: camera.state === 'paused' ? 'not_processing' : camera.state,
                    },
            ),
          }
        : data,
    );
  }
  return client.invalidateQueries({ queryKey: [LIVE_ACTIVITY_QUERY] });
}
interface ActivityContext {
  /** Which cameras the pills belong to. It outlives a re-read, so nothing replays. */
  scope: string;
  data: CameraLiveActivity | undefined;
  current: boolean;
  runtime: CameraHelperStatus | null;
}
const Context = createContext<ActivityContext | null>(null);

/** One text-only query for the visible group, shared by its cards and expanded pictures. */
export function CameraLiveActivityProvider({
  organizationId,
  cameraIds,
  runtime: sharedRuntime,
  children,
}: {
  organizationId: string;
  cameraIds: readonly string[];
  runtime?: CameraHelperStatus | null;
  children: ReactNode;
}) {
  const client = useQueryClient();
  const idsKey = [...new Set(cameraIds)].sort().join(',');
  const [{ active, generation }, setAccess] = useState({ active: false, generation: 0 });
  const [epoch, setEpoch] = useState(0);
  const [expiredAt, setExpiredAt] = useState<number | null>(null);
  const [runtime, setRuntime] = useState<CameraHelperStatus | null>(null);
  // Desktop never reports a hidden page (see LIVE_ACTIVITY_WATCHING_POLL_MS), so the
  // fast pace follows window focus, and reading at all follows the window being shown.
  const [focused, setFocused] = useState(false);
  const shown = useDesktopWindowShown();
  const query = useQuery({
    queryKey: [LIVE_ACTIVITY_QUERY, organizationId, idsKey, epoch, generation],
    queryFn: async ({ signal }) => {
      const ids = idsKey.split(',');
      const cameras: CameraLiveActivity['cameras'] = [];
      let observedAt = Infinity;
      for (let offset = 0; offset < ids.length; offset += LIVE_ACTIVITY_CAMERA_LIMIT) {
        const batch = ids.slice(offset, offset + LIVE_ACTIVITY_CAMERA_LIMIT);
        const params = new URLSearchParams(batch.map((id) => ['cameraId', id]));
        const response = await fetch(`/api/cameras/live-activity?${params}`, {
          signal,
          cache: 'no-store',
        });
        if (response.status === 429) throw new LiveActivityRateLimited('Camera activity is busy');
        if (!response.ok) throw new Error('Camera activity is unavailable');
        const { data } = responseSchema.parse(await response.json());
        if (
          data.organizationId !== organizationId ||
          data.cameras.length !== batch.length ||
          data.cameras.some((camera) => !batch.includes(camera.cameraId)) ||
          new Set(data.cameras.map((camera) => camera.cameraId)).size !== batch.length
        )
          throw new Error('Camera activity scope changed');
        observedAt = Math.min(observedAt, Date.parse(data.observedAt));
        cameras.push(...data.cameras);
      }
      return { organizationId, observedAt: new Date(observedAt).toISOString(), cameras };
    },
    enabled: active && idsKey !== '',
    refetchInterval: (current) =>
      liveActivityPollMs(
        current.state.data,
        Math.ceil(idsKey.split(',').length / LIVE_ACTIVITY_CAMERA_LIMIT),
        focused,
      ),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  useEffect(() => {
    const update = () => {
      const next =
        shown === true &&
        Boolean(window.electronAPI?.getCameraLiveFrame) &&
        !document.hidden &&
        navigator.onLine;
      setAccess((previous) =>
        previous.active === next
          ? previous
          : {
              active: next,
              generation: previous.generation + (next ? 1 : 0),
            },
      );
    };
    update();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, [shown]);
  useEffect(
    () => window.electronAPI?.onCameraLiveReset?.(() => setEpoch((value) => value + 1)),
    [],
  );
  useEffect(() => {
    const update = () => setFocused(document.hasFocus());
    update();
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, []);
  useEffect(() => {
    if (!active)
      void client.cancelQueries({
        queryKey: [LIVE_ACTIVITY_QUERY, organizationId, idsKey, epoch, generation],
        exact: true,
      });
  }, [active, client, organizationId, idsKey, epoch, generation]);
  useEffect(() => {
    const api = window.electronAPI;
    if (sharedRuntime !== undefined || !api?.getCameraLiveFrame) return;
    let disposed = false;
    let revision = 0;
    const unsubscribe = api.onCameraUpdate((status) => {
      revision += 1;
      setRuntime(status);
    });
    void api
      .getCameraStatus()
      .then((status) => {
        if (!disposed && revision === 0) setRuntime(status);
      })
      .catch(() => {
        if (!disposed && revision === 0) setRuntime(null);
      });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [epoch, organizationId, sharedRuntime]);
  // The bell and the feed learn of a reading separately (the bell every 30 s). When the
  // bell's camera review notice changes, read the feed now; when the feed sees a reading
  // the bell has not, read the bell now, so the Desktop's banner is not 30 s behind.
  const bellAskedAt = useRef(0);
  const feedAnsweredAt = useRef(0);
  useEffect(() => {
    feedAnsweredAt.current = query.dataUpdatedAt;
  }, [query.dataUpdatedAt]);
  useEffect(() => {
    if (!active) return;
    const cache = client.getQueryCache();
    const notice = () =>
      reviewNoticeSignature(
        cache.findAll({ queryKey: [NOTIFICATIONS_QUERY] }).map((entry) => entry.state.data),
      );
    let last = notice();
    return cache.subscribe((event) => {
      if (event.type !== 'updated' || event.query.queryKey[0] !== NOTIFICATIONS_QUERY) return;
      const next = notice();
      if (next === last) return;
      last = next;
      const now = Date.now();
      // The feed already knows: it asked the bell, or just answered itself.
      if (now - bellAskedAt.current < BELL_ECHO_MS || now - feedAnsweredAt.current < BELL_ECHO_MS)
        return;
      void client.invalidateQueries({ queryKey: [LIVE_ACTIVITY_QUERY] });
    });
  }, [active, client]);
  const pendingSeen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!query.data) return;
    const pending = new Set(
      query.data.cameras.flatMap((camera) =>
        camera.events.filter((event) => event.state === 'pending').map((event) => event.resultId),
      ),
    );
    const known = pendingSeen.current;
    // Today's readings last, so the cap only ever drops older ones: a large burst must
    // not look new again on every poll.
    const remembered = [...(known ?? [])].filter((id) => !pending.has(id));
    pendingSeen.current = new Set([...remembered, ...pending].slice(-Math.max(256, pending.size)));
    if (known && [...pending].some((id) => !known.has(id))) {
      bellAskedAt.current = Date.now();
      void client.invalidateQueries({ queryKey: [NOTIFICATIONS_QUERY] });
    }
  }, [client, query.data]);
  const observed = query.data ? Date.parse(query.data.observedAt) : NaN;
  const expiresAt = Math.min(query.dataUpdatedAt, observed) + LIVE_ACTIVITY_STALE_MS;
  const fresh =
    Number.isFinite(expiresAt) &&
    expiresAt > query.dataUpdatedAt &&
    observed <= query.dataUpdatedAt + 1_000 &&
    expiredAt !== expiresAt;
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    const timer = setTimeout(() => setExpiredAt(expiresAt), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  return (
    <Context.Provider
      value={{
        scope: `${organizationId}:${idsKey}`,
        data: query.data,
        current:
          active && fresh && (!query.isError || query.error instanceof LiveActivityRateLimited),
        runtime: sharedRuntime === undefined ? runtime : sharedRuntime,
      }}
    >
      {children}
    </Context.Provider>
  );
}

const NO_EVENTS: LiveActivityEvent[] = [];

export interface CameraActivityPill {
  text: string;
  productName?: string;
  title?: string;
  state: string;
}

// Desktop republishes its status every 5 s while a camera's video is arriving.
const LOCAL_STATUS_FRESH_MS = 15_000;

/**
 * This computer's last report on the camera's video; none means another computer
 * monitors it. A restarting or silent runtime keeps its last report, so only a
 * running runtime that reported recently can vouch that video is still arriving.
 */
export function useLocalCameraVideo(cameraId: string) {
  const runtime = useContext(Context)?.runtime;
  const video = runtime?.diagnostics?.cameras.find((entry) => entry.cameraId === cameraId);
  const reportedAt = runtime?.phase === 'running' ? Date.parse(runtime.updatedAt) : NaN;
  const [expiredAt, setExpiredAt] = useState<number | null>(null);
  useEffect(() => {
    if (!Number.isFinite(reportedAt)) return;
    const timer = setTimeout(
      () => setExpiredAt(reportedAt),
      Math.max(0, reportedAt + LOCAL_STATUS_FRESH_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [reportedAt]);
  return { video, current: Number.isFinite(reportedAt) && expiredAt !== reportedAt };
}

/**
 * Whether the feed's latest answer says this camera is paused, or null while the feed
 * has no answer for it yet (no feed, or not loaded). A tile uses this to let the feed
 * overrule the camera row its page loaded with. It reads the same data the activity
 * pill reads, stale or not, so one failed poll can never leave the pill saying Paused
 * while the tile falls back to an older row.
 */
export function useCameraFeedPaused(cameraId: string): boolean | null {
  const context = useContext(Context);
  const camera = context?.data?.cameras.find((entry) => entry.cameraId === cameraId);
  return camera ? camera.state === 'paused' : null;
}

/** Called once per viewer, so expansion reuses the same event and expiry. */
export function useCameraLiveActivity(cameraId: string, view: string): CameraActivityPill | null {
  const context = useContext(Context);
  const camera = context?.data?.cameras.find((entry) => entry.cameraId === cameraId);
  const runtime = context?.runtime;
  const { video: local, current: reportCurrent } = useLocalCameraVideo(cameraId);
  // The model reads the runtime's video, not this picture: an interrupted live view
  // alone does not stop processing, but a runtime that stopped reporting does.
  const processing =
    context?.current &&
    camera?.state === 'watching' &&
    reportCurrent &&
    runtime?.phase === 'running' &&
    runtime.paired &&
    !runtime.cloudError &&
    !runtime.monitoringFault &&
    !runtime.authenticationRequired &&
    !runtime.relinkReason &&
    !runtime.runtimeWarning &&
    local?.state === 'live' &&
    !local.loginNeeded;
  const events = processing ? camera.events : NO_EVENTS;
  const scope = `${context?.scope ?? ''}:${cameraId}`;
  const [display, setDisplay] = useState<LiveActivityDisplay>({
    scope,
    seen: [],
    ids: [],
    until: 0,
  });
  useEffect(() => {
    // Show the newest new event at once; keep the seen IDs and the shown event's deadline.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDisplay((previous) => nextLiveActivityDisplay(previous, scope, events, Date.now()));
  }, [scope, events]);
  useEffect(() => {
    if (display.ids.length === 0) return;
    const timer = setTimeout(
      () => setDisplay((previous) => nextLiveActivityDisplay(previous, scope, events, Date.now())),
      Math.max(0, display.until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [display.ids.length, display.until, scope, events]);
  if (!context) return null;
  if (camera?.state === 'paused' || view === 'hidden') return { text: 'Paused', state: 'paused' };
  const problem = localVideoProblem(local);
  if (problem) return { text: problem.label, state: 'no_video' };
  if (!processing) return { text: 'Not processing', state: 'not_processing' };
  const shown =
    display.scope === scope ? events.filter((entry) => display.ids.includes(entry.id)) : [];
  const event = shown[0];
  if (!event) return { text: 'Model watching', state: 'watching' };
  const status =
    event.state === 'pending'
      ? 'Pending review'
      : event.state === 'confirmed'
        ? 'Confirmed'
        : 'Stock change undone';
  const title = `Camera observation ${new Date(event.capturedAt).toLocaleTimeString()}`;
  if (shown.length > 1) {
    // One reading named several products: all of them, one line.
    const products = shown.map((entry) => {
      const name =
        entry.productName ?? (entry.quantity === null ? 'Movement detected' : 'Unidentified item');
      return entry.quantity === null
        ? name
        : `${name} ${entry.quantity < 0 ? '−' : '+'}${Math.abs(entry.quantity)}`;
    });
    return { text: `${products.join(', ')} · ${status}`, state: event.state, title };
  }
  const product =
    event.productName ?? (event.quantity === null ? 'Movement detected' : 'Unidentified item');
  const movement =
    event.quantity === null
      ? ''
      : event.quantity < 0
        ? ` · Taken −${Math.abs(event.quantity)}`
        : ` · Returned +${event.quantity}`;
  return {
    text: `${product}${movement} · ${status}`,
    productName: product,
    state: event.state,
    title,
  };
}

export function CameraLiveActivityPill({ activity }: { activity: CameraActivityPill | null }) {
  return activity ? (
    <span
      className="cam-live-activity"
      data-state={activity.state}
      title={activity.productName ? `${activity.text}. ${activity.title ?? ''}` : activity.title}
      role="status"
      aria-label={activity.text}
      aria-live="polite"
    >
      {activity.productName ? (
        <>
          <span className="cam-live-activity-product">{activity.productName}</span>
          <span>{activity.text.slice(activity.productName.length)}</span>
        </>
      ) : (
        activity.text
      )}
    </span>
  ) : null;
}
