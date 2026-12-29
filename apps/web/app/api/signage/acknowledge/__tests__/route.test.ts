import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  session: null as null | { userId: string; organizationId: string; role: string },
  upsert: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ getSession: () => Promise.resolve(h.session) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceRoleClient: () => ({ from: h.from }) }));

import { MONITORING_NOTICE_VERSION } from '@/lib/signage/notice';
import { SIGNAGE_ACK_KEY, SIGNAGE_ACK_VERSION_KEY } from '@/lib/signage/read';
import { POST } from '../route';

function req(origin?: string) {
  const headers: Record<string, string> = { host: 'app.test' };
  if (origin) headers.origin = origin;
  return new Request('https://app.test/api/signage/acknowledge', {
    method: 'POST',
    headers,
  }) as unknown as NextRequest;
}

const owner = { userId: 'user-1', organizationId: 'org-1', role: 'owner' };

beforeEach(() => {
  vi.clearAllMocks();
  h.session = owner;
  h.upsert.mockResolvedValue({ error: null });
  h.from.mockReturnValue({ upsert: h.upsert });
});

describe('POST /api/signage/acknowledge (PM-641)', () => {
  it('refuses a request without a session', async () => {
    h.session = null;
    const res = await POST(req('https://app.test'));
    expect(res.status).toBe(401);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('refuses staff: only an owner or manager makes the posting promise', async () => {
    h.session = { ...owner, role: 'staff' };
    const res = await POST(req('https://app.test'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      ok: false,
      error: {
        message: 'Only an owner or manager can confirm the notice is posted.',
        code: 'forbidden',
      },
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('refuses a cross-origin request before anything is written', async () => {
    const res = await POST(req('https://evil.example'));
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('csrf');
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('records when, who and which notice for the session’s own workspace', async () => {
    for (const role of ['owner', 'manager']) {
      h.upsert.mockClear();
      h.session = { ...owner, role };
      const res = await POST(req('https://app.test'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { acknowledgedAt: string; version: string } };
      expect(body.data.version).toBe(MONITORING_NOTICE_VERSION);

      expect(h.from).toHaveBeenCalledWith('org_settings');
      expect(h.upsert).toHaveBeenCalledTimes(1);
      const [rows, options] = h.upsert.mock.calls[0]!;
      const at = body.data.acknowledgedAt;
      expect(rows).toEqual([
        {
          organization_id: 'org-1',
          key: SIGNAGE_ACK_KEY,
          value: at,
          updated_by: 'user-1',
          updated_at: at,
        },
        {
          organization_id: 'org-1',
          key: SIGNAGE_ACK_VERSION_KEY,
          value: MONITORING_NOTICE_VERSION,
          updated_by: 'user-1',
          updated_at: at,
        },
      ]);
      expect(options).toEqual({ onConflict: 'organization_id,key' });
    }
  });

  it('reports a failed write without claiming it was saved', async () => {
    h.upsert.mockResolvedValue({ error: { message: 'boom', code: 'XX000' } });
    const res = await POST(req('https://app.test'));
    expect(res.status).toBe(500);
  });
});
