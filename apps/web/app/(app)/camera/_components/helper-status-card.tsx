import Link from 'next/link';
import { CheckCircle2, Download, ShieldCheck, TriangleAlert, WifiOff } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';
import {
  HELPER_STATE_COPY,
  HELPER_STATE_TONE,
  helperNeedsUpdateBeforePairing,
  resolveHelperCopy,
  type HelperPresentation,
} from '@/lib/cameras/helper-copy';
import { relativeAgeAgo } from '@/lib/requests/relative-age';
import { HelperRecheckButton } from './helper-recheck-button';
import { RuntimeUpdateLink } from './runtime-update-link';
import { RevokeHelperButton } from './revoke-helper-button';

/**
 * The only visual half left in the card — the icon per presentation. The
 * words, the tone and the rule that picks them live in
 * `lib/cameras/helper-copy.ts`, shared with the handheld, so the two surfaces
 * cannot describe the same runtime differently.
 */
const PRESENTATION_ICON: Record<HelperPresentation, LucideIcon> = {
  not_installed: Download,
  online: CheckCircle2,
  offline: WifiOff,
  update_required: TriangleAlert,
  revoked: ShieldCheck,
  update_first: TriangleAlert,
  multiple_online: TriangleAlert,
};

export function HelperStatusCard({
  helper,
  helpers,
  multipleHelpersOnline,
  canManage,
  configuredCameraCount,
  watchingCameraCount,
  thisComputerAgentId = null,
}: {
  helper: CameraHubModel['helper'];
  /** Every paired helper as an explicit row — the only thing a Disconnect may target. */
  helpers: CameraHubModel['helpers'];
  multipleHelpersOnline: boolean;
  canManage: boolean;
  configuredCameraCount: number;
  watchingCameraCount: number;
  /** The runtime inside this Desktop window (Release B on); marks its roster row. */
  thisComputerAgentId?: string | null;
}) {
  const copy = resolveHelperCopy({
    helper,
    helpers,
    multipleHelpersOnline,
    configuredCameraCount,
    watchingCameraCount,
  });
  const Icon = PRESENTATION_ICON[copy.presentation];
  // Read from the rule, not from the words: two runtimes online take the
  // headline, but an old revoked helper still needs its update action.
  const revokedNeedsUpdate = helperNeedsUpdateBeforePairing(helper);
  const updateInHelper = helper.state === 'update_required' || revokedNeedsUpdate;
  // The headline's `agentId` is whichever helper beat last — with two paired it
  // flips between page loads, so a Disconnect wired to it was a coin toss (#612).
  // A Disconnect only ever targets an explicit roster row: the one row when there
  // is one, or its own row in the list when there are several.
  const singleHelper = helpers.length === 1 ? (helpers[0] ?? null) : null;
  const roster = helpers.length > 1 ? helpers : null;
  const hasActions =
    updateInHelper ||
    (helper.nextAction?.kind === 'link' && Boolean(helper.nextAction.href)) ||
    helper.nextAction?.kind === 'recheck' ||
    singleHelper !== null;

  return (
    <section className="cam-helper cam-cloud-helper" aria-labelledby="camera-helper-title">
      <div className="cam-card-heading">
        <span className={`cam-card-icon ${copy.tone}`} aria-hidden="true">
          <Icon />
        </span>
        <div className="min-w-0 flex-1">
          <div className="cam-card-kicker">
            <span>Camera runtime</span>
            <span className={`pm-pill ${copy.tone}`}>{copy.label}</span>
          </div>
          <h2 id="camera-helper-title" className="cam-card-title">
            {copy.title}
          </h2>
        </div>
      </div>

      <p className="cam-card-copy">{copy.description}</p>

      {roster ? (
        // One row per paired machine, in the camera list's own row vocabulary.
        // The headline cannot say which machine it describes once two are
        // reporting, so the version lives here — on the row it belongs to.
        <ul className="cam-camera-rows" aria-label="Paired camera runtimes">
          {roster.map((row) => {
            const rowCopy = {
              ...HELPER_STATE_COPY[row.state],
              tone: HELPER_STATE_TONE[row.state],
            };
            return (
              <li key={row.agentId} className="cam-row">
                <div className="cam-row-main">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="cam-row-name">
                      {row.version
                        ? `Camera runtime v${row.version}`
                        : 'Camera runtime (version unknown)'}
                    </h3>
                    <span className={`pm-pill ${rowCopy.tone}`}>{rowCopy.label}</span>
                    {row.agentId.toLowerCase() === thisComputerAgentId?.toLowerCase() ? (
                      <span className="pm-pill is-aqua">This computer</span>
                    ) : null}
                  </div>
                  <p className="cam-row-meta">
                    {row.lastHeartbeatAt
                      ? `Last connection ${relativeAgeAgo(row.lastHeartbeatAt)}`
                      : 'Never connected'}
                    {' · '}
                    {row.ownedCameraCount === 0
                      ? 'no cameras'
                      : `${row.ownedCameraCount} ${row.ownedCameraCount === 1 ? 'camera' : 'cameras'}`}
                  </p>
                </div>
                {canManage ? (
                  <div className="cam-row-actions">
                    <RevokeHelperButton agentId={row.agentId} />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : helper.version || helper.lastHeartbeatAt ? (
        <dl className="cam-helper-facts">
          {helper.version ? (
            <div>
              <dt>Runtime version</dt>
              <dd>v{helper.version}</dd>
            </div>
          ) : null}
          {helper.lastHeartbeatAt ? (
            <div>
              <dt>Last connection</dt>
              <dd>{relativeAgeAgo(helper.lastHeartbeatAt)}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {canManage && hasActions ? (
        <div className="cam-helper-actions">
          {updateInHelper ? <RuntimeUpdateLink /> : null}
          {!updateInHelper && helper.nextAction?.kind === 'link' && helper.nextAction.href ? (
            <Link href={helper.nextAction.href} className="pm-btn is-aqua">
              {helper.nextAction.label}
            </Link>
          ) : null}
          {helper.nextAction?.kind === 'recheck' ? (
            <HelperRecheckButton
              label={helper.nextAction.label}
              lastHeartbeatAt={helper.lastHeartbeatAt}
            />
          ) : null}
          {singleHelper ? <RevokeHelperButton agentId={singleHelper.agentId} /> : null}
        </div>
      ) : null}
    </section>
  );
}
