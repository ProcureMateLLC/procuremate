import { CAMERA_MONTHLY_USD, formatUsd } from '@/lib/billing/pricing';

/**
 * What camera setup says when every camera slot is in use, before setup and at
 * Start watching. Pure, and imported by the client wizard, so no server-only.
 * The database (`guard_camera_plan_capacity`) is what enforces the limit; this
 * only explains it.
 */

/** The 409 code `/api/ui/cameras/activate` answers when the allowance refuses. */
export const CAMERA_ALLOWANCE_REACHED_CODE = 'camera_allowance_reached';

/** The prefix every version of the capacity guard's refusal starts with. */
export const CAMERA_ALLOWANCE_DB_MESSAGE = 'conflict: camera allowance reached';

export const CAMERA_ALLOWANCE_REACHED_MESSAGE =
  'All of your plan’s cameras are in use. Add a camera in Billing, then press “Start watching” again.';

export const CAMERA_BILLING_HREF = '/settings?tab=billing';
export const CAMERA_BILLING_LINK_LABEL = 'Add a camera in Billing';

/** Whether one more camera fits. Pausing keeps a slot; retired browser cameras hold none. */
export function hasFreeCameraSlot({
  capacity,
  allocated,
}: {
  capacity: number;
  allocated: number;
}): boolean {
  return allocated < capacity;
}

/** Whether a database error is the capacity guard's refusal. */
export function isCameraAllowanceRefusal(message: string | null | undefined): boolean {
  return (message ?? '').trim().toLowerCase().startsWith(CAMERA_ALLOWANCE_DB_MESSAGE);
}

/**
 * The notice above camera setup when every slot is used. A trial's one camera
 * cannot simply be topped up: more than one needs Pro with a card, so the
 * trial copy says so instead of promising a slot in Billing.
 */
export function allSlotsInUseCopy({ trial }: { trial: boolean }): {
  title: string;
  body: string;
  linkLabel: string;
} {
  return trial
    ? {
        title: 'Your trial’s camera is in use',
        body: `The free trial includes one camera. To add another, choose Pro with a card in Billing and add a camera (${formatUsd(CAMERA_MONTHLY_USD)} a month each). You can still fix or move the camera you have.`,
        linkLabel: 'Review billing',
      }
    : {
        title: 'All your plan’s cameras are in use',
        body: `To add another camera, add one in Billing first (${formatUsd(CAMERA_MONTHLY_USD)} a month). You can still fix or move a camera you already have.`,
        linkLabel: CAMERA_BILLING_LINK_LABEL,
      };
}

/**
 * What Start watching says when the allowance refuses a camera (409
 * `camera_allowance_reached`). The route answers one sentence for every plan;
 * a trial is told the same thing its setup notice says, because adding a
 * camera in Billing is not open to a trial until it chooses Pro with a card.
 */
export function allowanceReachedCopy({ trial }: { trial: boolean }): {
  message: string;
  label: string;
} {
  if (!trial)
    return { message: CAMERA_ALLOWANCE_REACHED_MESSAGE, label: CAMERA_BILLING_LINK_LABEL };
  const copy = allSlotsInUseCopy({ trial: true });
  return { message: `${copy.title}. ${copy.body}`, label: copy.linkLabel };
}
