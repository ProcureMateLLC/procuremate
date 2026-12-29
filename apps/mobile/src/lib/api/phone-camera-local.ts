import { requireOptionalNativeModule } from 'expo';
import { randomUUID } from 'expo-crypto';
import { Platform } from 'react-native';
import { z } from 'zod';

import type { SetupReceipt } from './phone-camera-setup';

export type SetupOperation =
  'authorize' | 'cameras' | 'scan' | 'credentials' | 'preview' | 'prepare' | 'close';
interface SetupNativeModule {
  isAvailable(): boolean;
  open(id: string, address: string, port: number, pin: string, expires: number): Promise<boolean>;
  request(
    id: string,
    operation: SetupOperation,
    body: string,
    token: string | null,
  ): Promise<unknown>;
  close(id: string): Promise<void>;
}

const native = requireOptionalNativeModule<SetupNativeModule>('PhoneCameraSetup');
export function supportsPhoneSetup(): boolean {
  return Platform.OS === 'ios' && native?.isAvailable() === true;
}

export class PhoneSetupProblem extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'PhoneSetupProblem';
  }
}

const wireSchema = z.union([
  z.object({ error: z.string().max(100) }).strict(),
  z
    .object({
      status: z.number().int(),
      contentType: z.enum(['application/json', 'image/jpeg']),
      body: z.string().max(3 * 1024 * 1024),
    })
    .strict(),
]);

/** Never calls fetch or the application's bearer transport. Preview is memory only. */
export const phoneSetupLocal = {
  async open(receipt: SetupReceipt) {
    const target = receipt.endpoint;
    const handle = randomUUID();
    if (
      !native ||
      !target ||
      !supportsPhoneSetup() ||
      !(await native.open(
        handle,
        target.address,
        target.port,
        target.certificate_sha256,
        Date.parse(receipt.expires_at),
      ))
    )
      throw new PhoneSetupProblem('local_connection_unavailable');
    return handle;
  },
  async request(
    id: string,
    operation: SetupOperation,
    body: object,
    token: string | null,
  ): Promise<unknown> {
    if (!native) throw new PhoneSetupProblem('local_connection_unavailable');
    const result = wireSchema.parse(
      await native.request(id, operation, JSON.stringify(body), token),
    );
    if ('error' in result) throw new PhoneSetupProblem(result.error);
    if (result.contentType === 'image/jpeg' && operation === 'preview' && result.status === 200)
      return `data:image/jpeg;base64,${result.body}`;
    if (result.contentType !== 'application/json') throw new PhoneSetupProblem('invalid_response');
    const parsed: unknown = JSON.parse(result.body);
    if (result.status < 200 || result.status >= 300) {
      const error = z.object({ error: z.string().max(100) }).safeParse(parsed);
      throw new PhoneSetupProblem(error.success ? error.data.error : 'invalid_response');
    }
    return parsed;
  },
  async close(id: string) {
    await native?.close(id);
  },
};

export function phoneSetupMessage(error: unknown): string {
  const code = error instanceof PhoneSetupProblem ? error.code : '';
  if (code === 'setup_expired')
    return 'This setup session ended. Start again on the facility Wi-Fi.';
  if (code === 'fresh_preview_required')
    return 'The picture stopped updating. Check the camera power and try live view again.';
  if (code === 'preview_in_use')
    return 'Close the live view on the facility computer, then try again.';
  if (
    ['setup_busy', 'scan_in_progress', 'capture_cleanup_pending', 'camera_check_busy'].includes(
      code,
    )
  )
    return 'The computer is still working. Wait a moment and try again.';
  if (code === 'cloud_unavailable')
    return 'The facility computer needs internet access. Reconnect it and try again.';
  if (code === 'camera_login_not_saved' || code === 'camera_keychain_unavailable')
    return 'Save the camera login on the facility computer, then try setup again.';
  if (code === 'prepared_restart')
    return 'Setup was interrupted before saving. Choose Start again and check a fresh live picture.';
  if (code === 'another_computer')
    return 'A setup session is already open for another computer. Resume that computer or wait five minutes and try again.';
  if (code === 'invalid_camera_address')
    return 'Enter the camera’s local IP address, such as 192.168.1.20.';
  if (
    code === 'camera_auth_rejected' ||
    code === 'credentials_rejected' ||
    code === 'camera_login_unavailable' ||
    code === 'authentication_failed'
  )
    return 'Check the camera account username and password in the camera’s own app, then try again. Use its Camera Account, not your ProcureMate login.';
  if (code === 'authentication_cooldown')
    return 'The camera refused the login. Correct its Camera Account password before trying again.';
  if (['stream_blank', 'stream_no_frames', 'stream_timeout', 'stream_not_open'].includes(code))
    return 'The camera did not provide a usable picture. Check its power and Wi-Fi, then try live view again.';
  if (code === 'setup_prepare_rejected' || code === 'unknown_camera')
    return 'This camera’s setup changed. Start again and check a fresh live picture.';
  return 'Use the same Wi-Fi as the facility computer. Allow Local Network for ProcureMate in iPhone Settings and allow ProcureMate through the computer firewall, then try again.';
}
