import Link from 'next/link';
import { Check, ClipboardList, Download, ScanSearch, ScanLine } from 'lucide-react';
import { deriveSetupStep, type SetupStepId } from '@/lib/cameras/setup-journey';
import { isRetiredBrowserCamera, type CameraHubModel } from '@/lib/cameras/camera-hub';
import { firstUncountedCamera } from '@/lib/cameras/starting-stock';

/**
 * The setup steps. Steps 1–3 are rendered from the shared contract so this card
 * and the desktop helper cannot disagree about where the user is; step 4,
 * counting the shelf, happens here on the web after the helper's setup ends, so
 * it is this card's own and appears only when the page knows which rooms have
 * been counted.
 *
 * Copy lives here, not in the contract. The page renders this card only while
 * the helper is ONLINE (outages belong to WatchPanel), so step 1 is always the
 * completed platform-neutral camera-runtime label with a checkmark — never an
 * instruction — and only steps 2 to 4 can be the active one.
 */
type CardStepId = SetupStepId | 4;

interface CardStep {
  id: CardStepId;
  state: 'todo' | 'active' | 'done';
}

const TITLES: Record<CardStepId, string> = {
  1: 'Connect camera runtime',
  2: 'Find your cameras',
  3: 'Choose what each camera watches',
  4: 'Count what’s on the shelf',
};

export function SetupJourneyCard({
  hub,
  countedRoomIds,
}: {
  hub: CameraHubModel;
  /** Rooms whose starting stock was confirmed; unknown leaves step 4 out. */
  countedRoomIds?: readonly string[] | null;
}) {
  // A retired browser camera is no setup progress: the runtime never found it, and
  // nothing can make it watch. Counting it finished steps 2 and 3 and hid the card.
  const cameras = hub.cameras.filter((camera) => !isRetiredBrowserCamera(camera));
  const journey = deriveSetupStep({
    helperInstalled: hub.helper.state !== 'not_installed',
    helperOnline: hub.helper.state === 'online',
    helperPaired: hub.helper.agentId !== null,
    camerasDiscovered: cameras.length,
    camerasAssigned: cameras.filter((c) => c.room !== null && c.state !== 'needs_setup').length,
  });

  const counting = countedRoomIds != null;
  const uncounted = counting ? firstUncountedCamera(cameras, new Set(countedRoomIds)) : null;
  const countStep: CardStep = {
    id: 4,
    state: !journey.complete ? 'todo' : uncounted ? 'active' : 'done',
  };
  const steps: CardStep[] = [...journey.steps, ...(counting ? [countStep] : [])];

  // Nothing to guide once every step is done; the camera list speaks for itself.
  // (With the helper online, a camera watching a room means steps 1–3 are done —
  // outages never reach this card, the page routes them to WatchPanel instead.)
  if (journey.complete && uncounted === null) return null;

  // Step 1 can never be active here (the page gates this card to an online
  // helper), so its body exists only to satisfy the record shape.
  const bodies: Record<CardStepId, string> = {
    1: 'Connect the camera runtime on one facility computer.',
    2: 'Your camera runtime is connected and scanning for supported network cameras. If one has not appeared, turn on ONVIF or RTSP in its app.',
    3: 'Choose a room, then drag a box around the selected shelf area — setup can’t finish without one. Confirmed changes become proposed inventory updates for review.',
    4: 'Count each item on the watched shelf once, so the camera starts from the right numbers.',
  };
  const icons = { 1: Download, 2: ScanSearch, 3: ScanLine, 4: ClipboardList } satisfies Record<
    CardStepId,
    typeof Download
  >;
  return (
    <section className="cam-setup" aria-labelledby="camera-setup-title">
      <div className="cam-section-heading">
        <div>
          <p className="cam-page-kicker">One-time setup</p>
          <h2 id="camera-setup-title" className="cam-section-title">
            Get this location watching
          </h2>
          <p className="cam-section-copy">
            {steps.length === 4 ? 'Four steps.' : 'Three steps.'} ProcureMate keeps your place as
            you go.
          </p>
        </div>
      </div>
      <ol className="cam-setup-steps">
        {steps.map((step) => {
          const StepIcon = icons[step.id];
          return (
            <li key={step.id} className={`cam-setup-step is-${step.state}`}>
              <span aria-hidden className="cam-setup-step-icon">
                {step.state === 'done' ? <Check strokeWidth={3} /> : <StepIcon />}
              </span>
              <div className="min-w-0">
                <p className="cam-setup-step-title">
                  {TITLES[step.id]}
                  <span className="sr-only">
                    {step.state === 'done'
                      ? ' (done)'
                      : step.state === 'active'
                        ? ' (current)'
                        : ''}
                  </span>
                </p>
                {step.state === 'active' ? (
                  <p className="cam-setup-step-copy">{bodies[step.id]}</p>
                ) : null}
                {step.id === 4 && step.state === 'active' && uncounted ? (
                  <Link
                    href={`/camera/${encodeURIComponent(uncounted.id)}/starting-stock`}
                    className="pm-btn is-primary cam-setup-step-action"
                  >
                    {uncounted.room ? `Count ${uncounted.room.name}` : TITLES[4]}
                  </Link>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
