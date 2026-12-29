import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { BILLING_PLANS, formatUsd } from '@/lib/billing/pricing';
import { allSlotsInUseCopy, CAMERA_BILLING_HREF } from '@/lib/billing/camera-allowance-copy';

export function CameraPlanCallout({
  overCapacity = false,
  allSlotsInUse = null,
}: {
  overCapacity?: boolean;
  /**
   * Every camera slot is used, so a new camera would be refused at Start
   * watching. Advisory: camera setup also fixes and moves existing cameras.
   */
  allSlotsInUse?: { trial: boolean } | null;
}) {
  if (allSlotsInUse) {
    const copy = allSlotsInUseCopy(allSlotsInUse);
    return (
      <Card className="p-5 sm:p-6" role="status">
        <h2 className="font-bold text-card-foreground">{copy.title}</h2>
        <p className="mb-4 mt-2 text-body-sm text-muted-foreground">{copy.body}</p>
        <Button asChild>
          <Link href={CAMERA_BILLING_HREF}>{copy.linkLabel}</Link>
        </Button>
      </Card>
    );
  }
  // The default card shows only with no camera allowance. An unexpired trial
  // always has one (cameraEntitlement), so this card never offers a trial.
  const pro = BILLING_PLANS.pro;
  return (
    <Card className="p-5 sm:p-6">
      <h2 className="font-bold text-card-foreground">
        {overCapacity ? 'Camera monitoring is paused' : 'Add camera monitoring with Pro'}
      </h2>
      <p className="mb-4 mt-2 text-body-sm text-muted-foreground">
        {overCapacity
          ? 'Your configured cameras exceed your plan allowance. Disconnect an extra camera or add camera capacity in Billing to resume monitoring.'
          : `${pro.name} is ${formatUsd(pro.monthlyUsd)}/month with ${pro.includedCameras} camera${pro.includedCameras === 1 ? '' : 's'} included. Buildings and rooms are unlimited. Inventory works without it.`}
      </p>
      <Button asChild>
        <Link href="/settings?tab=billing">View plans</Link>
      </Button>
    </Card>
  );
}
