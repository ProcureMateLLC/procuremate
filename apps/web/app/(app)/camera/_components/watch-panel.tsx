import { CLIP_EGRESS_AUTHORIZATION_MESSAGE } from '@/lib/camera/clip-egress';
import { Camera, CheckCircle2, Eye, TriangleAlert } from 'lucide-react';
import {
  countConfiguredCameras,
  isRetiredBrowserCamera,
  RUNTIME_UPDATE_HREF,
  type CameraHubModel,
} from '@/lib/cameras/camera-hub';
import { BROWSER_CAMERA_RETIRED_REASON } from '@/lib/cameras/connection-type';
import { RUNTIME_UPDATE_STEPS } from '@/lib/cameras/helper-copy';
import { relativeAgeAgo } from '@/lib/requests/relative-age';

/**
 * The hub's answer to the only question it exists to answer: is this location being
 * watched right now?
 *
 * Copy lives here rather than in `camera-hub.ts`, matching `setup-journey.ts` — the
 * model returns state, each surface writes its own words.
 */
export function WatchPanel({
  hub,
  canManage,
  helperSetupEnabled = true,
  countsUpdateAutomatically = false,
}: {
  hub: CameraHubModel;
  canManage: boolean;
  helperSetupEnabled?: boolean;
  /** Autonomous mode is on (PM-497): clear changes skip review. */
  countsUpdateAutomatically?: boolean;
}) {
  const { watching, attention, total } = hub.coverage;
  const configuredCameraCount = countConfiguredCameras(hub.cameras);
  const helper = hub.helper;
  // An INSTALLED helper that has stopped reporting is an outage in its own right:
  // /api/cron/helper-health emails the org for exactly this state, so this panel must
  // never read "all clear" at the same moment (two surfaces showing the same fact must
  // never disagree). Folding it into `clear` fixes the headline, the support line and
  // the is-clear styling at once. `not_installed` is excluded on purpose — nothing
  // has stopped at a location that never installed a camera runtime.
  const helperDown =
    helperSetupEnabled &&
    (helper.state === 'offline' ||
      helper.state === 'update_required' ||
      helper.state === 'revoked');
  // Used-up AI credit leaves the cameras watching, but nothing they see is named.
  const namingPaused = hub.aiCreditExhausted === true;
  // Nothing can be recorded while the deployment is not accepting vision results,
  // so "all clear" would be a lie no matter how healthy the cameras look.
  const clear =
    total > 0 && attention === 0 && !helperDown && !hub.inferenceDisabled && !namingPaused;
  const StatusIcon = clear
    ? CheckCircle2
    : total === 0
      ? Camera
      : attention > 0
        ? TriangleAlert
        : Eye;

  return (
    // The space belongs in the static text: prettier-plugin-tailwindcss strips a
    // leading space from inside the expression, which silently welds the two classes
    // into one that does not exist.
    <section className={`cam-watch ${clear ? 'is-clear' : ''}`} aria-label="Monitoring status">
      <div className="cam-card-heading">
        <span
          className={`cam-card-icon ${clear ? 'is-pos' : attention > 0 ? 'is-warn' : 'is-aqua'}`}
        >
          <StatusIcon aria-hidden="true" />
        </span>
        <div>
          <p className="cam-watch-eyebrow">Monitoring</p>
          <h2 className="cam-watch-headline">
            {headline({ watching, attention, total, configuredCameraCount, clear, namingPaused })}
          </h2>
        </div>
      </div>
      <p className="cam-watch-support">
        {support({
          hub,
          watching,
          attention,
          total,
          configuredCameraCount,
          clear,
          canManage,
          helperSetupEnabled,
          countsUpdateAutomatically,
        })}
      </p>

      {hub.inferenceDisabled ? (
        <p role="status" className="cam-watch-support">
          {hub.inferenceDisabledReason === 'workspace_not_authorized'
            ? CLIP_EGRESS_AUTHORIZATION_MESSAGE
            : 'Camera analysis is switched off for this deployment, so nothing these cameras see is being recorded yet. Nothing on this screen can turn it on — ask ProcureMate.'}
        </p>
      ) : null}

      {/* With other cameras needing attention, the sentence above leads with them;
          used-up credit still applies to the ones that are watching. */}
      {namingPaused && attention > 0 ? (
        <p role="status" className="cam-watch-support">
          {creditSupport(canManage)}
        </p>
      ) : null}

      {/* The evidence behind the sentence above, and the one fact that separates "my
          helper crashed an hour ago" from "this workspace has not had a helper in
          days" — two situations the same words otherwise describe. The helper's own
          window says "Running / Linked" without naming the workspace it is linked to,
          so a helper paired to a different account looks healthy on the desk and
          silent here; the timestamp is what makes that visible. */}
      {helperDown && helper.lastHeartbeatAt ? (
        <p className="cam-watch-meta">
          {`Last reported ${relativeAgeAgo(helper.lastHeartbeatAt)}`}
          {helper.version ? ` · Camera runtime v${helper.version}` : ''}
        </p>
      ) : null}

      {total > 0 ? (
        <>
          {/* One segment per camera. A filled segment is a shelf someone can stop
              thinking about. Below two cameras it carries nothing the sentence does
              not already say, and a single unfilled bar just reads as a stalled
              progress meter — so it earns its place only from two up. */}
          {total > 1 ? (
            <div className="cam-strip" role="img" aria-label={`${watching} of ${total} watching`}>
              {hub.cameras.map((camera) => (
                <span
                  key={camera.id}
                  className={`cam-strip-seg ${
                    camera.state === 'monitoring' || camera.state === 'connected'
                      ? 'is-watching'
                      : ''
                  }`}
                />
              ))}
            </div>
          ) : null}
          <p className="cam-strip-legend">
            {watching} of {total} {total === 1 ? 'camera' : 'cameras'} watching
            {hub.totalPendingReviews > 0
              ? ` · ${hub.totalPendingReviews} ${
                  hub.totalPendingReviews === 1 ? 'proposed change needs' : 'proposed changes need'
                } review`
              : ''}
          </p>
        </>
      ) : null}
    </section>
  );
}

/** Used-up AI credit, in the words the hub's row uses: still watching, nothing named. */
function creditSupport(canManage: boolean): string {
  return canManage
    ? 'This workspace’s AI credit is used up, so the cameras can’t name what moves. Each movement still waits in Review for a person to name. Add AI credit and naming resumes on its own.'
    : 'This workspace’s AI credit is used up, so the cameras can’t name what moves. Each movement still waits in Review for a person to name. Ask an owner or manager to add AI credit.';
}

function headline({
  watching,
  attention,
  total,
  configuredCameraCount,
  clear,
  namingPaused,
}: {
  watching: number;
  attention: number;
  total: number;
  configuredCameraCount: number;
  clear: boolean;
  namingPaused: boolean;
}): string {
  if (configuredCameraCount === 0) return 'No cameras are connected yet.';
  if (clear) {
    return total === 1 ? 'Your camera is watching.' : `All ${total} cameras are watching.`;
  }
  if (namingPaused && attention === 0 && watching > 0) {
    return total === 1
      ? 'Your camera is watching, but it can’t name products.'
      : `All ${total} cameras are watching, but they can’t name products.`;
  }
  if (watching === 0) return 'Nothing is being watched right now.';
  return `${watching} of ${total} cameras are watching.`;
}

function support({
  hub,
  watching,
  attention,
  total,
  configuredCameraCount,
  clear,
  canManage,
  helperSetupEnabled,
  countsUpdateAutomatically,
}: {
  hub: CameraHubModel;
  watching: number;
  attention: number;
  total: number;
  configuredCameraCount: number;
  clear: boolean;
  canManage: boolean;
  helperSetupEnabled: boolean;
  countsUpdateAutomatically: boolean;
}): string {
  // Lead with the helper when it is the cause: one dead helper takes every camera with
  // it, and fixing it fixes all of them at once. These two outrank both the empty state
  // and the all-clear state — an org with no cameras yet must still be told the helper
  // stopped, because the 15-minute sweep is emailing them about exactly that.
  if (helperSetupEnabled && hub.helper.state === 'offline') {
    return attention > 0
      ? 'The camera runtime has stopped reporting, so its cameras are not watching. Check that the facility computer is switched on and the camera runtime is running.'
      : 'The camera runtime has stopped reporting. Check that the facility computer is switched on and the camera runtime is running.';
  }
  if (helperSetupEnabled && hub.helper.state === 'update_required') {
    return `The camera runtime needs a newer version. ${RUNTIME_UPDATE_STEPS}`;
  }
  if (helperSetupEnabled && hub.helper.state === 'revoked') {
    if (hub.helper.nextAction?.href === RUNTIME_UPDATE_HREF) {
      return `This camera runtime was disconnected and is out of date. Update it on the facility computer, then reconnect this workspace. ${RUNTIME_UPDATE_STEPS}`;
    }
    return 'This camera runtime was disconnected from this workspace, so its cameras have stopped reporting. Reconnect it from the facility computer.';
  }
  // Used-up AI credit stops every watching camera naming products at once, and the
  // workspace can fix it itself, so it is named once here rather than left to each row.
  // When other cameras also need attention, they lead and credit gets its own line.
  if (hub.aiCreditExhausted && attention === 0) return creditSupport(canManage);
  // A retired browser camera is neither configured nor waiting for setup, so it is
  // left out of the "found and still needs setup" count.
  const retired = hub.cameras.filter(isRetiredBrowserCamera).length;
  const needsSetup = total - configuredCameraCount - retired;
  if (configuredCameraCount === 0 && needsSetup > 0) {
    return needsSetup === 1
      ? 'A camera was found and still needs setup. Choose its room to connect it.'
      : `${needsSetup} cameras were found and still need setup. Choose a room for each camera to connect it.`;
  }
  if (total === 0) {
    // Staff have no Add camera button, and /camera/connect sends them back here.
    if (!canManage) return 'Ask an owner or manager to add a camera.';
    // While Helper setup is off for this session, the page's Add camera leads to
    // the page that asks ProcureMate to switch it on.
    if (!helperSetupEnabled) {
      return 'Choose Add camera to ask ProcureMate to switch camera setup on for you.';
    }
    return hub.helper.state === 'not_installed'
      ? 'Get ProcureMate Desktop on a computer at this location, then add a camera.'
      : 'Select one shelf area for each camera. Confirmed changes become proposed inventory updates for review.';
  }
  if (clear) {
    // "We will tell you" has a real delay behind it: the sweep runs every 15
    // minutes and a camera has to be quiet for an hour before it counts as
    // offline. Saying so is the difference between a promise and a surprise.
    if (countsUpdateAutomatically) {
      return hub.totalPendingReviews > 0
        ? 'Monitoring is active. Clear changes update counts automatically; the rest are waiting for review.'
        : 'Monitoring is active. Clear changes update counts automatically and show in Activity, and we email you within about an hour if a camera stops.';
    }
    return hub.totalPendingReviews > 0
      ? 'Monitoring is active. Proposed inventory updates are waiting for review.'
      : 'Monitoring is active. Camera changes appear as proposed inventory updates for review, and we email you within about an hour if a camera stops.';
  }
  // Nothing can fix a retired browser camera, so "needs attention" would send
  // people troubleshooting it. It is never counted as a camera to fix; its real
  // next step is named instead: remove it (and, when nothing else is wrong, add
  // a camera).
  const them = retired === 1 ? 'the retired camera' : `the ${retired} retired cameras`;
  if (retired > 0 && retired === attention) {
    return canManage
      ? `${BROWSER_CAMERA_RETIRED_REASON}. Remove ${them} under Manage, then choose Add camera.`
      : `${BROWSER_CAMERA_RETIRED_REASON}. Ask an owner or manager to remove ${them} and add a camera.`;
  }
  if (helperSetupEnabled && hub.helper.state === 'not_installed') {
    return 'Get ProcureMate Desktop on the computer at this location to connect its camera runtime.';
  }
  const fixable = attention - retired;
  const label = fixable === 1 ? 'camera needs' : 'cameras need';
  if (retired > 0) {
    return canManage
      ? `${fixable} ${label} attention. ${BROWSER_CAMERA_RETIRED_REASON}, so remove ${them} under Manage.`
      : `${fixable} ${label} attention. ${BROWSER_CAMERA_RETIRED_REASON}, so ask an owner or manager to remove ${them}.`;
  }
  return watching === 0
    ? `${fixable} ${label} attention before anything is being watched.`
    : `${fixable} ${label} attention. The rest are still watching.`;
}
