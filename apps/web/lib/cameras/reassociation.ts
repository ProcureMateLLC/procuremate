import { z } from 'zod';
import { deviceInfoText } from './device-info';

/** Shared with the Helper and SQL: inspect raw query names without decoding. */
export function rtspPathHasCredentials(path: string): boolean {
  const question = path.indexOf('?');
  const pathname = question < 0 ? path : path.slice(0, question);
  if (/(user(name)?|usr|login|account|pass(word|wd)?|pwd|auth|token|secret)=/i.test(pathname))
    return true;
  if (question < 0) return false;
  return path
    .slice(question + 1)
    .split('&')
    .some((part) => {
      const name = part.split('=', 1)[0] ?? '';
      return (
        name.includes('%') ||
        /auth|token|key|pass|pwd|secret|signature|user|usr|login|account|cred/i.test(name)
      );
    });
}

// The reconnect RPC's original check, kept beside the shared rule: it also
// catches a second '?' and credential names after a bare '&'.
const BROAD_CREDENTIAL_NAME = /[?&][^=]*(auth|token|key|pass|secret|signature)[^=]*=/i;

/** What the cloud refuses on reconnect: anything either rule flags (fails closed). */
export function reconnectPathHasCredentials(path: string): boolean {
  return rtspPathHasCredentials(path) || BROAD_CREDENTIAL_NAME.test(path);
}

const nullableText = z.string().max(2048).nullable();
export const reconnectSnapshotSchema = z
  .object({
    ip_address: nullableText,
    mac_address: nullableText,
    rtsp_url: nullableText,
    onvif_service_url: nullableText,
    onvif_profile_token: nullableText,
    agent_identity: nullableText,
    onvif_epr: nullableText,
    cloud_provider: nullableText,
    cloud_device_id: nullableText,
    removed_at: nullableText,
    setup_dismissed_at: nullableText,
    status: z.string().max(40),
    room_id: z.string().uuid().nullable(),
  })
  .strict();

export const reconnectConnectionSchema = z
  .object({
    identity_key: z.string().min(1).max(500),
    ip: z.ipv4(),
    mac: z.string().max(40).nullable(),
    onvif_epr: z.string().max(500).nullable(),
    rtsp_port: z.number().int().min(1).max(65535).nullable(),
    rtsp_scheme: z.enum(['rtsp', 'rtsps']).nullable(),
    rtsp_path: z
      .string()
      .max(2048)
      .nullable()
      .refine((path) => {
        if (path === null) return true;
        if (!path.startsWith('/') || /[#@]/.test(path)) return false;
        return !reconnectPathHasCredentials(path);
      }, 'Camera stream paths must not contain credentials.'),
  })
  .strict();

export const reconnectRequestSchema = z
  .object({
    request_id: z.string().uuid(),
    agent_id: z.string().uuid(),
    saved_camera_id: z.string().uuid(),
    candidate_camera_id: z.string().uuid(),
    expected_saved: reconnectSnapshotSchema,
    expected_candidate: reconnectSnapshotSchema,
    local_connection: reconnectConnectionSchema,
  })
  .strict();

export function cameraReconnectSnapshot(camera: {
  ip_address: string | null;
  mac_address: string | null;
  rtsp_url: string | null;
  onvif_service_url: string | null;
  onvif_profile_token: string | null;
  status: string;
  room_id: string | null;
  device_info: unknown;
}): z.infer<typeof reconnectSnapshotSchema> {
  return {
    ip_address: camera.ip_address,
    mac_address: camera.mac_address,
    rtsp_url: camera.rtsp_url?.replace(/^(rtsps?:\/\/)[^/]*@/i, '$1') ?? null,
    onvif_service_url: camera.onvif_service_url?.replace(/^(https?:\/\/)[^/]*@/i, '$1') ?? null,
    onvif_profile_token: camera.onvif_profile_token,
    status: camera.status,
    room_id: camera.room_id,
    agent_identity: deviceInfoText(camera.device_info, 'agent_identity'),
    onvif_epr: deviceInfoText(camera.device_info, 'onvif_epr'),
    cloud_provider: deviceInfoText(camera.device_info, 'cloud_provider'),
    cloud_device_id: deviceInfoText(camera.device_info, 'cloud_device_id'),
    removed_at: deviceInfoText(camera.device_info, 'removed_at'),
    setup_dismissed_at: deviceInfoText(camera.device_info, 'setup_dismissed_at'),
  };
}

export function canReconnectSavedCamera(
  snapshot: z.infer<typeof reconnectSnapshotSchema>,
): boolean {
  return (
    !!snapshot.ip_address &&
    !snapshot.mac_address &&
    !snapshot.onvif_epr &&
    !snapshot.cloud_provider &&
    !snapshot.cloud_device_id &&
    !snapshot.removed_at &&
    !snapshot.setup_dismissed_at &&
    (!snapshot.agent_identity || snapshot.agent_identity === `ip:${snapshot.ip_address}`)
  );
}
