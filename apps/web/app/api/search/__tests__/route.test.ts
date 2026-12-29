import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';

const { getSession, createClient } = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { standard: {} },
}));

import { GET } from '../route';

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
});

function wireCameras(data: unknown[]) {
  const cameraQuery = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    then: (resolve: (value: { data: unknown[]; error: null }) => unknown) =>
      Promise.resolve({ data, error: null }).then(resolve),
  };
  const emptyQuery = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    ilike: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue({ data: [], error: null }),
  };
  createClient.mockResolvedValue({
    from: vi.fn((table: string) => (table === 'cameras' ? cameraQuery : emptyQuery)),
  });
  return cameraQuery;
}

it('searches the current room name without matching the legacy camera label', async () => {
  const cameraQuery = wireCameras([
    { id: 'camera-1', label: 'Old shelf name', rooms: { name: 'Main pantry' } },
    { id: 'camera-2', label: 'Pantry', rooms: { name: 'Kitchen' } },
  ]);
  const response = await GET(new NextRequest('https://app.test/api/search?q=pantry'));
  expect(cameraQuery.select).toHaveBeenCalledWith(
    'id, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
  );
  expect(cameraQuery.eq).toHaveBeenCalledWith('organization_id', 'org-1');
  expect(await response.json()).toMatchObject({
    ok: true,
    data: { cameras: [{ id: 'camera-1', label: 'Main pantry' }] },
  });
});

it('finds the exact displayed numbered camera name', async () => {
  const rooms = {
    name: 'Pantry',
    cameras: [
      { id: 'camera-1', created_at: '2026-09-08T00:00:00Z' },
      { id: 'camera-2', created_at: '2026-09-08T01:00:00Z' },
    ],
  };
  wireCameras([
    { id: 'camera-1', rooms },
    { id: 'camera-2', rooms },
  ]);
  const response = await GET(new NextRequest('https://app.test/api/search?q=Pantry%202'));
  expect(await response.json()).toMatchObject({
    ok: true,
    data: { cameras: [{ id: 'camera-2', label: 'Pantry 2' }] },
  });
});

it('finds unassigned cameras and applies the result limit after matching names', async () => {
  wireCameras([
    { id: 'camera-assigned', rooms: { name: 'Pantry' } },
    ...Array.from({ length: 6 }, (_, index) => ({ id: `camera-${index}`, rooms: null })),
  ]);
  const response = await GET(new NextRequest('https://app.test/api/search?q=Unassigned%20camera'));
  expect(await response.json()).toMatchObject({
    ok: true,
    data: {
      cameras: Array.from({ length: 5 }, (_, index) => ({
        id: `camera-${index}`,
        label: 'Unassigned camera',
      })),
    },
  });
});
