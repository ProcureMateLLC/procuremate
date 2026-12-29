import 'server-only';

import { getEnv } from '@/lib/env';
import type { HostedInferenceAnswer } from '@/lib/camera/hosted-inference';
import { isAgentVersionSupported } from '@/lib/camera/availability';
import { isClipEgressAuthorized } from '@/lib/camera/clip-egress';
import { cloudRecognitionReady } from '@/lib/vision/clip-recognition';

const env = getEnv();
const minimumVersion = env.CAMERA_AGENT_MIN_VERSION ?? null;

/**
 * Server-authoritative rollout policy. hostedInferenceFor gives each workspace
 * the same configuration and facility-authorization answer the clip routes use.
 * Other refusals, such as exhausted AI credit, still apply separately.
 * The public connect flag controls entry-point visibility only.
 */
export const cameraAgentServerPolicy = Object.freeze({
  pairingEnabled: env.CAMERA_AGENT_PAIRING_ENABLED === 'true',
  hostedInferenceFor(organizationId: string): HostedInferenceAnswer {
    if (!cloudRecognitionReady(env)) return { enabled: false, reason: 'not_configured' };
    if (!isClipEgressAuthorized(organizationId, env)) {
      return { enabled: false, reason: 'workspace_not_authorized' };
    }
    return { enabled: true, reason: null };
  },
  /**
   * The facility allowlist alone, whatever the deployment's configuration. The
   * health cron uses it so an unlisted workspace's expected not-ready Helper is
   * a watch line, while a deployment-wide not_configured outage still pages.
   */
  clipEgressAuthorizedFor(organizationId: string): boolean {
    return isClipEgressAuthorized(organizationId, env);
  },
  minimumVersion,
  isVersionSupported(installedVersion: string | null | undefined): boolean {
    return isAgentVersionSupported(installedVersion, minimumVersion);
  },
});
