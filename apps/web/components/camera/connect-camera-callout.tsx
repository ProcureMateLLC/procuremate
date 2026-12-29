import Link from 'next/link';
import { Camera } from 'lucide-react';
import { CAMERA_SETUP_SUPPORT_MAILTO } from '@/lib/camera/availability';
import type { CameraOffer, OnboardingReading } from '@/lib/camera/setup-access';
import { DESKTOP_RUNTIME_SUMMARY } from '@/lib/cameras/helper-copy';
import { BILLING_PLANS, formatUsd } from '@/lib/billing/pricing';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

const PRO = BILLING_PLANS.pro;

/**
 * The setup card's Reading line, after "Reading:". It matches what the Cameras
 * page will say. With reading off the Helper skips every frame: nothing is read
 * and nothing reaches Review changes.
 */
const READING_LINE: Record<OnboardingReading, string> = {
  on: 'not yet checked on your shelf. The Cameras page shows whether ProcureMate is reading it.',
  workspace_not_authorized:
    'off until ProcureMate switches it on, after your facility approves sending camera clips to Google Gemini. Until then the camera shows live video only and nothing reaches Review changes.',
  not_configured:
    'not available yet. The camera shows live video only and nothing reaches Review changes.',
};

/**
 * Onboarding's camera step (PM-640). It renders the server's camera offer
 * (`resolveCameraOffer`, built on the gate /camera/connect obeys), so only a person
 * who can set a camera up today gets the setup card. Everyone else gets one
 * sentence with the real reason and the one next step it promises support can
 * keep, never a second upgrade card: Home already shows the plan card on its
 * first load. `billingHref` lets a selected plan own the one billing action.
 *
 * Built from shared primitives because onboarding sits outside the (app) layout
 * and does not load design.css.
 */
export function ConnectCameraCallout({
  offer,
  trialOnly,
  reading,
  billingHref = '/settings?tab=billing',
}: {
  offer: CameraOffer;
  trialOnly: boolean;
  /** Whether the camera would be read (`resolveOnboardingReading`). */
  reading: OnboardingReading;
  billingHref?: string;
}) {
  const trial = trialOnly ? 'Your trial includes one camera. ' : '';
  if (offer === 'connect') {
    return (
      <Card className="flex items-start gap-4 p-5 sm:p-6">
        <span
          aria-hidden
          className="grid h-11 w-11 flex-none place-items-center rounded-lg bg-aqua-soft text-navy"
        >
          <Camera className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="font-bold text-card-foreground">Camera monitoring</h2>
          <p className="mt-1 text-body-sm leading-normal text-muted-foreground">
            {`${trial}Setup runs in ProcureMate Desktop on a computer at your location. ${DESKTOP_RUNTIME_SUMMARY}`}
          </p>
          <ul className="mb-4 mt-3 space-y-1 text-body-sm leading-normal text-muted-foreground">
            <li>
              <strong className="text-card-foreground">Live feed:</strong> connect the camera in
              setup.
            </li>
            <li>
              <strong className="text-card-foreground">Watching:</strong> starts when you draw the
              shelf area.
            </li>
            <li>
              <strong className="text-card-foreground">Product list:</strong> add what’s on that
              shelf so changes can be matched to it.
            </li>
            <li>
              <strong className="text-card-foreground">Reading:</strong> {READING_LINE[reading]}
            </li>
            <li>
              <strong className="text-card-foreground">Counts:</strong> change when you approve them
              in Review changes. An owner or manager can let clear changes update counts
              automatically in Camera settings.
            </li>
          </ul>
          <div className="flex flex-wrap gap-2.5">
            <Button asChild>
              <Link href="/camera/connect">Connect your first camera</Link>
            </Button>
            <Button asChild variant="secondary">
              <Link href="/desktop">Get ProcureMate Desktop</Link>
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  const next = {
    ask_support: {
      text: `${trial}Camera setup isn’t switched on for you yet. ProcureMate switches it on workspace by workspace and connects your camera with you.`,
      label: 'Email ProcureMate',
      href: CAMERA_SETUP_SUPPORT_MAILTO,
    },
    desktop_pending: {
      text: 'Your trial includes one camera, but it needs a ProcureMate Desktop update that isn’t out yet. ProcureMate will tell you when you can connect it.',
      label: 'Email ProcureMate',
      href: CAMERA_SETUP_SUPPORT_MAILTO,
    },
    desktop_unknown: {
      text: 'Your trial includes one camera. We couldn’t check just now whether ProcureMate Desktop is ready for it, so ProcureMate will tell you when you can connect it.',
      label: 'Email ProcureMate',
      href: CAMERA_SETUP_SUPPORT_MAILTO,
    },
    plan_required: {
      text: `Camera monitoring needs the ${PRO.name} plan: ${formatUsd(PRO.monthlyUsd)}/month with ${PRO.includedCameras} camera${PRO.includedCameras === 1 ? '' : 's'} included. Inventory works without it.`,
      label: 'Review plans',
      href: billingHref,
    },
    over_allowance: {
      text: 'Camera monitoring is paused: more cameras are connected than your plan allows. Disconnect one, or add camera capacity in Billing.',
      label: 'Review billing',
      href: billingHref,
    },
  }[offer];
  return (
    <div className="flex flex-col items-start gap-2.5">
      <p className="text-body-sm text-navy-60">{next.text}</p>
      <Button asChild variant="secondary" size="sm">
        {next.href.startsWith('mailto:') ? (
          <a href={next.href}>{next.label}</a>
        ) : (
          <Link href={next.href}>{next.label}</Link>
        )}
      </Button>
    </div>
  );
}
