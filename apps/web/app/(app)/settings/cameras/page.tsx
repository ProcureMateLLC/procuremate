import Link from 'next/link';
import { PageHeader } from '@/components/design/page-header';
import { BackLink } from '@/components/design/back-link';
import { cameraReadSnapshot } from '@/lib/cameras/read-snapshot';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { loadCameraHub } from '@/lib/cameras/camera-hub-load';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { cameraAccessForSession } from '@/lib/camera/preview-access';
import { CameraInventoryRefresh } from '@/components/camera/camera-inventory-refresh';
import { loadCameraPlanAccess } from '@/lib/billing/camera-access';
import { CameraMonitoringHub } from '../../camera/_components/camera-monitoring-hub';
import { CameraPlanCallout } from '@/components/camera/camera-plan-callout';
import { countConfiguredCameras } from '@/lib/cameras/camera-hub';
import { readSignageAcknowledgment } from '@/lib/signage/read';
import { cameraSettingsInJourney, decideMonitoringNoticeStep } from '@/lib/signage/notice-step';
import { MonitoringNoticeStep } from '@/components/signage/monitoring-notice-step';
import { loadAutonomousMode } from '@/lib/cameras/autonomous-mode-load';
import { loadCountedCameraRooms } from '@/lib/cameras/starting-stock-load';
export const dynamic = 'force-dynamic';
export default async function CameraSettingsPage() {
  const [session, helperSetupEnabled] = await Promise.all([
    requireSession(),
    cameraAccessForSession(),
  ]);
  const canManage = canAdminister(session.role);
  const supabase = await createClient();
  const noticeAcknowledgment = readSignageAcknowledgment(supabase, session.organizationId);

  const [planAccess, hub, autonomousMode, countedRoomIds] = await Promise.all([
    loadCameraPlanAccess(supabase, session.organizationId),
    loadCameraHub(
      supabase,
      session.organizationId,
      cameraAgentServerPolicy.minimumVersion,
      cameraAgentServerPolicy.hostedInferenceFor(session.organizationId),
    ),
    loadAutonomousMode(supabase, session.organizationId),
    loadCountedCameraRooms(supabase, session.organizationId),
  ]);

  // PM-641: the monitoring notice waits here, above the Desktop card's "Camera
  // setup" button, until an owner or manager acknowledges it. It shows once a
  // camera is past setup, a Helper is linked, or this person can start setup
  // (the same condition as "Add camera", plus setup switched on for them).
  // Otherwise, nothing. Desktop's tray "Camera setup" skips this page; see
  // cameraSettingsInJourney for where those people meet the notice.
  const noticeStep = decideMonitoringNoticeStep({
    cameraJourney: cameraSettingsInJourney({
      configuredCameras: countConfiguredCameras(hub.cameras),
      linkedHelpers: hub.helpers.length,
      canStartSetup: canManage && planAccess.allowed && helperSetupEnabled,
    }),
    ...(await noticeAcknowledgment),
    canAcknowledge: canManage,
  });

  const snapshotAt = cameraReadSnapshot();
  return (
    <div className="cam-page">
      <CameraInventoryRefresh snapshotAt={snapshotAt} />
      <PageHeader
        back={<BackLink href="/dashboard#cameras" label="Home" />}
        title="Camera settings"
        subtitle="Manage cameras and check their connections."
        actions={
          canManage && planAccess.allowed ? (
            <Link href="/camera/connect" className="pm-btn is-primary">
              Add camera
            </Link>
          ) : null
        }
      />
      {!planAccess.allowed ? <CameraPlanCallout overCapacity={planAccess.capacity > 0} /> : null}
      <MonitoringNoticeStep
        step={noticeStep}
        vertical={session.vertical}
        facilityName={session.organizationName}
      />
      <CameraMonitoringHub
        presentation="settings"
        organizationId={session.organizationId}
        organizationName={session.organizationName}
        hub={hub}
        canManage={canManage}
        helperSetupEnabled={helperSetupEnabled}
        monitoringBlocked={!planAccess.allowed}
        countsUpdateAutomatically={autonomousMode?.enabled === true}
        countedRoomIds={countedRoomIds}
      />
    </div>
  );
}
