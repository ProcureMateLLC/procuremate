import { describe, expect, it } from 'vitest';
import { buildMobileRoomQr, renderRoomQrSvg } from '../room-qr';

const room = {
  id: '44444444-4444-4444-8444-444444444444',
  name: 'Supply',
  qr_token: 'a'.repeat(32),
  qr_enabled: false,
  updated_at: '2026-09-03T12:00:00Z',
};

describe('native room QR rendering', () => {
  it('returns a Base64 SVG for the native image loader with an absolute public URL', () => {
    const result = buildMobileRoomQr(room, 'https://www.procuremateai.com/');
    expect(result.url).toBe(`https://www.procuremateai.com/r/${room.qr_token}`);
    expect(result.enabled).toBe(false);
    expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(result.imageUri).toMatch(/^data:image\/svg\+xml;base64,/);
    const svg = Buffer.from(result.imageUri!.split(',')[1]!, 'base64').toString('utf8');
    expect(svg).toContain('<svg');
    expect(svg).toContain('<path');
    expect(svg).not.toContain('<script');
    expect(svg).toBe(renderRoomQrSvg(result.url!));
  });

  it('leaves an uncreated code uncreated and does not render a fake QR', () => {
    expect(
      buildMobileRoomQr({ ...room, qr_token: null }, 'https://www.procuremateai.com'),
    ).toMatchObject({ url: null, imageUri: null, enabled: false });
  });
});
