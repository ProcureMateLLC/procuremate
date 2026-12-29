import { Suspense } from 'react';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { cameraAllowance } from '@/lib/camera/setup-access';
import { resolveCameraSetup } from '@/lib/camera/setup-access-load';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { createClient } from '@/lib/supabase/server';
import { loadCameraHub } from '@/lib/cameras/camera-hub-load';
import { CameraConnectWizard } from './_components/camera-connect-wizard';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { CameraPlanCallout } from '@/components/camera/camera-plan-callout';
import { CAMERA_SETUP_NOT_ON_TITLE, CAMERA_SETUP_SUPPORT_MAILTO } from '@/lib/camera/availability';
import { readSignageAcknowledgment } from '@/lib/signage/read';
import { decideMonitoringNoticeStep } from '@/lib/signage/notice-step';
import { hasFreeCameraSlot } from '@/lib/billing/camera-allowance-copy';
import { logger } from '@/lib/logger';
import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';

export default async function CameraConnectPage() {
  const session = await requireSession();
  if (!canAdminister(session.role)) redirect('/camera');
  const supabase = await createClient();
  // Camera setup also reconnects, fixes logins and redraws areas for cameras
  // already set up, so a failed allowance read must not become an error page.
  // The database guard still enforces the limit at Start watching.
  let access: Awaited<ReturnType<typeof loadCameraPlanAccess>> | null = null;
  try {
    access = await loadCameraPlanAccess(supabase, session.organizationId);
  } catch (error) {
    logger.warn('camera allowance unavailable for camera setup', {
      subsystem: 'web:camera',
      organization_id: session.organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // The same gate onboarding's completion step builds on. It does not read the
  // published Desktop: a Release B candidate under QA reaches this page before it
  // is published, and activation itself refuses an older Helper ("update
  // ProcureMate Desktop to use a trial camera", guard_camera_plan_capacity).
  // An unread allowance lets setup open, as above.
  const setup = resolveCameraSetup(
    access ? cameraAllowance(access) : { allowed: true, capacity: 0, trialOnly: false },
    session.email,
  );
  if (setup === 'plan_required' || setup === 'over_allowance') {
    return <CameraPlanCallout overCapacity={setup === 'over_allowance'} />;
  }
  // Every slot in use: a new camera would be refused at Start watching, so say
  // so before the person walks the whole setup. It stays a notice, not a gate.
  const slotsFull =
    access && !hasFreeCameraSlot(access) ? { trial: access.trialEndsAt !== null } : null;

  // Camera-runtime setup is still gated. Every "Add camera" in the app lands here,
  // as does an existing standalone Helper's "Continue in ProcureMate" button, so a
  // silent bounce to the hub reads as a broken flow — say what happened and give
  // the one real next step: ProcureMate switches setup on and connects the camera
  // with them. Support switches it on workspace by workspace, but the check is per
  // person (lib/camera/availability.ts), so the heading speaks to this person
  // rather than claiming the whole workspace is off.
  if (setup === 'ask_support') {
    return (
      <div className="cam-onboarding-shell">
        <PageHeader
          back={<BackLink href="/camera" label="Cameras" />}
          title={CAMERA_SETUP_NOT_ON_TITLE}
        />
        <section className="cam-flow-card">
          <h2 className="cam-flow-card-title">We’ll set it up with you</h2>
          <p className="cam-flow-card-copy">
            Camera setup is switched on workspace by workspace. Email{' '}
            <a href={CAMERA_SETUP_SUPPORT_MAILTO} className="pm-teal-link">
              support@procuremateai.com
            </a>{' '}
            and ProcureMate will switch it on and connect your camera with you.
          </p>
          <div className="cam-flow-card-body flex flex-wrap items-center gap-2.5">
            <a href={CAMERA_SETUP_SUPPORT_MAILTO} className="pm-btn is-primary">
              Email ProcureMate
            </a>
            <Link href="/camera" className="pm-btn">
              Back to cameras
            </Link>
          </div>
        </section>
      </div>
    );
  }

  // PM-641: the monitoring notice step for this page. The wizard shows it on the
  // plain setup card, holds the `?pair=` leg on it before anything is claimed
  // (Desktop's tray "Camera setup" comes this way), and repeats it beside the
  // `?finish=` completion while handing straight back. The automatic legs never
  // show it. It is not a hard gate; the enforced check before a camera watches
  // is the clip consent (#1021). Only owners and managers reach this point
  // (staff were redirected above), so the person here can make the promise.
  const noticeStep = decideMonitoringNoticeStep({
    cameraJourney: true,
    ...(await readSignageAcknowledgment(supabase, session.organizationId)),
    canAcknowledge: true,
  });

  // The cloud cannot probe the Helper's loopback port (see the wizard), but it
  // does know whether this org has a Helper heartbeating somewhere. That is the
  // difference between "install it" and "open this on the Helper's computer",
  // and it comes from the same hub model /camera renders so the two never disagree.
  const hub = await loadCameraHub(
    supabase,
    session.organizationId,
    cameraAgentServerPolicy.minimumVersion,
    cameraAgentServerPolicy.hostedInferenceFor(session.organizationId),
  );

  return (
    <Suspense>
      <CameraConnectWizard
        helper={{ state: hub.helper.state, version: hub.helper.version }}
        monitoringNotice={{
          step: noticeStep,
          vertical: session.vertical,
          facilityName: session.organizationName,
        }}
        slotsFull={slotsFull}
        trialCamera={access?.trialEndsAt != null}
        workspaceName={session.organizationName}
      />
    </Suspense>
  );
}
