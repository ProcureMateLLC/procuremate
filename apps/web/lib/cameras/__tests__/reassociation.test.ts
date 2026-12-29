import pathCases from '../../../../../fixtures/camera/rtsp-credential-path-cases.json';
import { describe, expect, it } from 'vitest';
import {
  cameraReconnectSnapshot,
  canReconnectSavedCamera,
  reconnectConnectionSchema,
  reconnectPathHasCredentials,
  rtspPathHasCredentials,
} from '../reassociation';

export const snapshot = (ip = '192.168.1.1') =>
  cameraReconnectSnapshot({
    ip_address: ip,
    mac_address: null,
    rtsp_url: null,
    onvif_service_url: null,
    onvif_profile_token: null,
    status: 'paused',
    room_id: null,
    device_info: { agent_identity: `ip:${ip}` },
  });
export const connection = {
  identity_key: 'ip:192.168.1.2',
  ip: '192.168.1.2',
  mac: null,
  onvif_epr: null,
  rtsp_port: 554,
  rtsp_scheme: 'rtsp',
  rtsp_path: '/stream1',
};

describe('camera reassociation contract', () => {
  it('only offers explicit recovery for visible legacy IP identities', () => {
    expect(canReconnectSavedCamera(snapshot())).toBe(true);
    for (const mutation of [
      { mac_address: 'AA:BB:CC:DD:EE:FF' },
      { onvif_epr: 'urn:id' },
      { agent_identity: 'cloud:nest:one' },
      { removed_at: 'now' },
      { setup_dismissed_at: 'now' },
    ]) {
      expect(canReconnectSavedCamera({ ...snapshot(), ...mutation })).toBe(false);
    }
  });
  it.each([
    '/stream?password=secret',
    '/stream?%74oken=secret',
    '/user@secret',
    '//user:secret@host',
    '/x#secret',
  ])('refuses credential-bearing stream path %s', (rtsp_path) => {
    expect(reconnectConnectionSchema.safeParse({ ...connection, rtsp_path }).success).toBe(false);
  });
  it('removes legacy URL userinfo from cloud setup snapshots', () => {
    const result = cameraReconnectSnapshot({
      ...snapshot(),
      rtsp_url: 'rtsp://user:secret@192.168.1.1/stream',
      onvif_service_url: 'http://user:secret@192.168.1.1/onvif',
      device_info: {},
    });
    expect(result.rtsp_url).toBe('rtsp://192.168.1.1/stream');
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});

describe('shared Helper/web/SQL credential-path rule', () => {
  it.each(pathCases.credential)('rejects credential path %s', (path) => {
    expect(rtspPathHasCredentials(path)).toBe(true);
    const parsed = reconnectConnectionSchema.safeParse({ ...connection, rtsp_path: path });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues[0]?.message).toBe(
        'Camera stream paths must not contain credentials.',
      );
  });
  it.each(pathCases.clean)('accepts ordinary camera path %s', (path) => {
    expect(rtspPathHasCredentials(path)).toBe(false);
    expect(reconnectConnectionSchema.safeParse({ ...connection, rtsp_path: path }).success).toBe(
      true,
    );
  });
  it('examines raw query names, preserving separators and case', () => {
    expect(rtspPathHasCredentials('/live?channel=1&USER_NAME=x')).toBe(true);
    expect(rtspPathHasCredentials('/live?%=x')).toBe(true);
    expect(rtspPathHasCredentials('/live?channel=token')).toBe(false);
  });
});

describe('cloud reconnect refusal (shared rule plus the broader name check)', () => {
  it.each(pathCases.credential)('refuses shared-rule credential path %s', (path) => {
    expect(reconnectPathHasCredentials(path)).toBe(true);
  });
  it.each(pathCases.clean)('accepts ordinary camera path %s', (path) => {
    expect(reconnectPathHasCredentials(path)).toBe(false);
  });
  // The Helper's shared rule lets these through; the cloud still refuses them,
  // so a Helper that sends one fails closed instead of storing it in a receipt.
  it.each(pathCases.server_refused)('refuses %s on reconnect', (path) => {
    expect(rtspPathHasCredentials(path)).toBe(false);
    expect(reconnectPathHasCredentials(path)).toBe(true);
    const parsed = reconnectConnectionSchema.safeParse({ ...connection, rtsp_path: path });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues[0]?.message).toBe(
        'Camera stream paths must not contain credentials.',
      );
  });
});
