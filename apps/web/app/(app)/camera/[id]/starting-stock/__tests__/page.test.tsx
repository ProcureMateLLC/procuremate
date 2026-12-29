import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StartingStockPlan } from '@/lib/cameras/starting-stock';

const { requireSession, createClient, loadPlan, redirect, notFound } = vi.hoisted(() => ({
  requireSession: vi.fn(),
  createClient: vi.fn(),
  loadPlan: vi.fn(),
  redirect: vi.fn((): never => {
    throw new Error('NEXT_REDIRECT');
  }),
  notFound: vi.fn((): never => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('@/lib/auth/session', () => ({ requireSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient }));
vi.mock('next/navigation', () => ({ redirect, notFound }));
vi.mock('@/lib/cameras/starting-stock-load', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadStartingStockPlan: loadPlan,
}));
vi.mock('../starting-stock-form', () => ({
  StartingStockForm: ({
    cameraId,
    initialPlan,
  }: {
    cameraId: string;
    initialPlan: StartingStockPlan;
  }) => (
    <div>
      Stock for {cameraId} ({initialPlan.state})
    </div>
  ),
}));

import { StartingStockRpcError } from '@/lib/cameras/starting-stock-load';
import StartingStockPage from '../page';

const id = '11111111-1111-4111-8111-111111111111';
const plan = (overrides: Partial<StartingStockPlan> = {}) => ({
  state: 'ready',
  roomName: 'Main pantry',
  lastCountedLabel: 'Not counted yet',
  ...overrides,
});
let query: {
  select: ReturnType<typeof vi.fn>;
  eq: ReturnType<typeof vi.fn>;
  maybeSingle: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.clearAllMocks();
  requireSession.mockResolvedValue({
    role: 'manager',
    organizationId: 'org-1',
  });
  query = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: { id, label: 'Old shelf name', rooms: { name: 'Main pantry' } },
      error: null,
    }),
  };
  createClient.mockResolvedValue({ from: vi.fn(() => query) });
  loadPlan.mockResolvedValue(plan());
});
afterEach(cleanup);

it('names the camera by its room and loads the plan for the session organization', async () => {
  render(await StartingStockPage({ params: Promise.resolve({ id }) }));

  expect(
    screen.getByText(/Main pantry · Count what's in Main pantry so the camera starts/),
  ).toBeVisible();
  expect(screen.queryByText(/Old shelf name/)).not.toBeInTheDocument();
  expect(screen.getByText(`Stock for ${id} (ready)`)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Camera settings' })).toHaveAttribute(
    'href',
    '/settings/cameras',
  );
  expect(query.eq).toHaveBeenCalledWith('organization_id', 'org-1');
  expect(query.eq).toHaveBeenCalledWith('id', id);
  expect(loadPlan).toHaveBeenCalledWith(expect.anything(), 'org-1', id);
});

it('says when the room was last counted', async () => {
  loadPlan.mockResolvedValue(plan({ lastCountedLabel: 'Last counted 2 days ago' }));
  render(await StartingStockPage({ params: Promise.resolve({ id }) }));
  expect(screen.getByText('Last counted 2 days ago')).toBeVisible();
});

it('says a room was never counted', async () => {
  render(await StartingStockPage({ params: Promise.resolve({ id }) }));
  expect(screen.getByText('Not counted yet')).toBeVisible();
});

it('sends staff back before reading anything', async () => {
  requireSession.mockResolvedValue({ role: 'staff', organizationId: 'org-1' });
  await expect(StartingStockPage({ params: Promise.resolve({ id }) })).rejects.toThrow(
    'NEXT_REDIRECT',
  );
  expect(redirect).toHaveBeenCalledWith('/camera');
  expect(createClient).not.toHaveBeenCalled();
  expect(loadPlan).not.toHaveBeenCalled();
});

it('answers not found for a camera the preflight cannot see', async () => {
  loadPlan.mockRejectedValue(new StartingStockRpcError('not found: camera'));
  await expect(StartingStockPage({ params: Promise.resolve({ id }) })).rejects.toThrow(
    'NEXT_NOT_FOUND',
  );
});

it('sends back a person the count RPC refuses', async () => {
  loadPlan.mockRejectedValue(new StartingStockRpcError('forbidden: capability'));
  await expect(StartingStockPage({ params: Promise.resolve({ id }) })).rejects.toThrow(
    'NEXT_REDIRECT',
  );
  expect(redirect).toHaveBeenCalledWith('/camera');
});
