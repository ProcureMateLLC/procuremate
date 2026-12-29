'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Camera } from 'lucide-react';
import type { ComponentProps } from 'react';
import { CameraLiveView } from '@/components/camera/camera-live-view';
import { CameraLiveActivityProvider } from '@/components/camera/camera-live-activity';
import type { CameraHubModel } from '@/lib/cameras/camera-hub';
import type { CameraHelperStatus } from '@/lib/platform';
import { CameraStatusList } from './camera-status-list';

type Props = Omit<ComponentProps<typeof CameraStatusList>, 'cameras' | 'dismissedCameras'> & {
  hub: CameraHubModel;
  organizationId: string;
  runtime: CameraHelperStatus | null;
};

/** One selected camera, reusing the same live view and management actions as Home. */
export function CameraWorkspace({ hub, organizationId, runtime, ...controls }: Props) {
  const searchParams = useSearchParams();
  const selected =
    hub.cameras.find((camera) => camera.id === searchParams.get('camera')) ?? hub.cameras[0];
  const cameraHref = (id: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('camera', id);
    return `/settings/cameras?${params.toString()}`;
  };

  if (!selected) {
    return <CameraStatusList {...controls} cameras={[]} dismissedCameras={hub.dismissedCameras} />;
  }

  return (
    <>
      <section className="cam-workspace" aria-label="Camera workspace">
        <nav className="cam-workspace-rail" aria-label="Choose a camera">
          <h2 className="cam-card-kicker">Your cameras · {hub.cameras.length}</h2>
          <ul className="cam-workspace-list">
            {hub.cameras.map((camera) => (
              <li key={camera.id}>
                <Link
                  href={cameraHref(camera.id)}
                  scroll={false}
                  className={`cam-workspace-choice ${camera.id === selected.id ? 'is-selected' : ''}`}
                  aria-current={camera.id === selected.id ? 'true' : undefined}
                >
                  <Camera size={18} aria-hidden="true" />
                  <span>
                    <strong>{camera.label}</strong>
                    {camera.room?.name.trim().toLowerCase() !==
                    camera.label.trim().toLowerCase() ? (
                      <span>{camera.room?.name ?? 'No room assigned'}</span>
                    ) : null}
                    <span className={`pm-pill ${camera.pill.tone ?? ''}`}>{camera.pill.label}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <div className="cam-workspace-detail">
          {selected.room?.name.trim().toLowerCase() !== selected.label.trim().toLowerCase() ? (
            <p className="cam-card-copy">
              {selected.room?.name ?? 'Assign a room to finish setup'}
            </p>
          ) : null}
          <CameraLiveActivityProvider
            organizationId={organizationId}
            cameraIds={[selected.id]}
            runtime={runtime}
          >
            <CameraLiveView
              key={selected.id}
              cameraId={selected.id}
              label={selected.label}
              hideHeading
              editAreaHref={
                controls.canManage && controls.helperSetupEnabled && selected.rediscoverable
                  ? `/camera/connect?edit_camera=${encodeURIComponent(selected.id)}`
                  : undefined
              }
              canManage={controls.canManage}
              room={selected.room ?? undefined}
              paused={selected.state === 'paused'}
              clipConsentNeeded={selected.clipConsentNeeded}
            />
          </CameraLiveActivityProvider>
          <CameraStatusList {...controls} cameras={[selected]} heading="Camera details" />
        </div>
      </section>
      {(hub.dismissedCameras?.length ?? 0) > 0 ? (
        <CameraStatusList
          {...controls}
          cameras={[]}
          dismissedCameras={hub.dismissedCameras}
          heading="Removed cameras"
        />
      ) : null}
    </>
  );
}
