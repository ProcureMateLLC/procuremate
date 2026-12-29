import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getEnv } from '@/lib/env';

export const GRANT_TTL_SECONDS = 7200; // 2h

export interface GuestGrant {
  roomId: string;
  orgId: string;
  vertical: string;
  name: string;
  tokenHash: string;
  iat: number;
  exp: number;
}

export function roomQrTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// Dev-only fallback — prod requires ROOM_QR_GRANT_SECRET (enforced in lib/env.ts).
function secret(): string {
  return getEnv().ROOM_QR_GRANT_SECRET ?? 'dev-room-qr-grant-secret-do-not-use-in-prod';
}

function nowSeconds(now?: number): number {
  return now ?? Math.floor(Date.now() / 1000);
}

function sign(payloadB64: string): string {
  return createHmac('sha256', secret()).update(payloadB64).digest('base64url');
}

export function signGuestGrant(
  payload: Omit<GuestGrant, 'iat' | 'exp'>,
  opts: { ttlSeconds?: number; now?: number } = {},
): string {
  const iat = nowSeconds(opts.now);
  const full: GuestGrant = { ...payload, iat, exp: iat + (opts.ttlSeconds ?? GRANT_TTL_SECONDS) };
  const body = Buffer.from(JSON.stringify(full)).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyGuestGrant(
  token: string | undefined | null,
  opts: { now?: number } = {},
): GuestGrant | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot < 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const g = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as GuestGrant;
    if (!g.roomId || !g.orgId || !g.vertical || typeof g.exp !== 'number') return null;
    if (typeof g.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(g.tokenHash)) return null;
    if (nowSeconds(opts.now) >= g.exp) return null;
    return g;
  } catch {
    return null;
  }
}
