import { beforeEach, describe, expect, it, vi } from 'vitest';

const { redirect } = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect }));

import LocationsRedirect from '@/app/(app)/locations/page';
import ReceivingRedirect from '@/app/(app)/receiving/page';
import ReportsRedirect from '@/app/(app)/reports/page';

describe('consolidated product redirects', () => {
  beforeEach(() => redirect.mockClear());

  it('retires the Locations index into rooms-first Inventory', async () => {
    await LocationsRedirect({ searchParams: Promise.resolve({}) });
    expect(redirect).toHaveBeenCalledWith('/inventory');
  });

  it('preserves a Locations building deep link in the Inventory list escape hatch', async () => {
    await LocationsRedirect({ searchParams: Promise.resolve({ building: 'main house' }) });
    expect(redirect).toHaveBeenCalledWith('/inventory?view=all&building=main%20house');
  });

  it('moves Reports behind the single Activity door', () => {
    ReportsRedirect();
    expect(redirect).toHaveBeenCalledWith('/timeline?tab=reports');
  });

  it('moves Receiving into Restock and preserves invoice intake state', async () => {
    await ReceivingRedirect({
      searchParams: Promise.resolve({ add: '1', mode: 'invoice' }),
    });
    expect(redirect).toHaveBeenCalledWith('/buy?tab=receiving&add=1&mode=invoice');
  });
});
