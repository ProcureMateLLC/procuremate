import { isClipEgressAuthorized } from '@/lib/camera/clip-egress';
import { cloudRecognitionReady, type CloudRecognitionEnv } from '@/lib/vision/clip-recognition';

/**
 * Whether a heartbeat's reply asks its Helper to check cloud recognition again
 * now (`recheck_recognition: true`).
 *
 * A Helper refused by `GET /api/agent/models` waits out a backoff of up to 15
 * minutes before it asks again, so a workspace switched on for clip reading
 * stayed blind that long. The reply asks only when the Helper says it is not
 * reading and `/models` would now answer it 200: clip reading is configured and
 * this workspace is switched on. Helpers before 0.3.22 ignore the reply, and a
 * Helper that is already confirmed does not check again.
 */
export function asksRecognitionRecheck(input: {
  offline: boolean;
  recognitionReady: boolean | undefined;
  organizationId: string;
  env: CloudRecognitionEnv & { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS?: string };
}): boolean {
  return (
    !input.offline &&
    input.recognitionReady === false &&
    cloudRecognitionReady(input.env) &&
    isClipEgressAuthorized(input.organizationId, input.env)
  );
}
