import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as InventoryReads from '@/lib/inventory/reads';

const { agentReviews, pageOf } = vi.hoisted(() => ({
  agentReviews: vi.fn(),
  pageOf: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({
  requireSession: () =>
    Promise.resolve({ organizationId: 'org-1', userId: 'user-1', role: 'manager' }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: () => Promise.resolve({}) }));
vi.mock('@/lib/cameras/autonomous-mode-load', () => ({
  loadAutonomousMode: () => Promise.resolve({ enabled: false }),
}));
vi.mock('@/lib/inventory/reads', async (importOriginal) => ({
  reviewCardItemOf: (await importOriginal<typeof InventoryReads>()).reviewCardItemOf,
  listLiveInventoryRows: () => Promise.resolve([]),
  listInventoryCategories: () => Promise.resolve([]),
  getPendingInferenceReviewPageForOrg: agentReviews,
  getPendingInferenceReviewPageOf: pageOf,
  getPendingDetectionsForOrg: () => Promise.resolve({}),
}));
vi.mock('@/lib/locations/reads', () => ({ listLocations: () => Promise.resolve([]) }));
vi.mock('@/components/inventory/agent-detections-panel', () => ({
  AgentDetectionsPanel: ({ page }: { page: number }) => <div>Queue page {page}</div>,
}));
vi.mock('@/components/inventory/add-item-sheet', () => ({ AddItemSheet: () => null }));
vi.mock('@/components/inventory/needs-review-modal', () => ({ NeedsReviewModal: () => null }));
vi.mock('@/components/camera/camera-inventory-refresh', () => ({
  CameraInventoryRefresh: () => null,
}));

import CameraReviewPage from '../page';
import { reviewReadingHref } from '@/lib/notifications/review-notice';

const READING = '33333333-3333-4333-8333-333333333333';

describe('reviewReadingHref', () => {
  it('names the reading for the page and anchors its card', () => {
    expect(reviewReadingHref(READING.toUpperCase())).toBe(
      `/inventory/review?reading=${READING}#camera-review-${READING}`,
    );
    expect(reviewReadingHref('not-a-uuid')).toBe('/inventory/review');
  });
});

beforeEach(() => {
  agentReviews.mockImplementation((_sb: unknown, _org: string, page: number) =>
    Promise.resolve({
      reviews: [],
      page,
      pageSize: 10,
      total: 25,
      photoTotal: 0,
      cameras: [],
      mayHaveMore: false,
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CameraReviewPage opened from a link to one card (PM-621)', () => {
  it('opens the page the linked reading is on, whatever page the link names', async () => {
    pageOf.mockResolvedValue({ page: 3 });
    render(
      await CameraReviewPage({
        searchParams: Promise.resolve({ reading: READING, reviewPage: '1' }),
      }),
    );
    expect(pageOf).toHaveBeenCalledWith(expect.anything(), 'org-1', READING, undefined);
    expect(agentReviews).toHaveBeenCalledWith(expect.anything(), 'org-1', 3, undefined);
    expect(screen.getByText('Queue page 3')).toBeInTheDocument();
    expect(screen.queryByText('That change is no longer waiting')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says a reading that is no longer waiting, and opens no other card for it', async () => {
    pageOf.mockResolvedValue('not_waiting');
    render(await CameraReviewPage({ searchParams: Promise.resolve({ reading: READING }) }));
    expect(screen.getByRole('status')).toHaveTextContent('That change is no longer waiting');
    expect(agentReviews).toHaveBeenCalledWith(expect.anything(), 'org-1', 1, undefined);
  });

  it('never says a reading it could not place is no longer waiting', async () => {
    pageOf.mockResolvedValue('unknown');
    render(
      await CameraReviewPage({
        searchParams: Promise.resolve({ reading: READING, reviewPage: '2' }),
      }),
    );
    expect(screen.getByRole('status')).toHaveTextContent('Couldn’t find that change on this page');
    expect(screen.getByRole('status')).toHaveTextContent('It may still be waiting.');
    expect(screen.queryByText('That change is no longer waiting')).toBeNull();
    expect(agentReviews).toHaveBeenCalledWith(expect.anything(), 'org-1', 2, undefined);
  });

  it('ignores a malformed reading id', async () => {
    render(await CameraReviewPage({ searchParams: Promise.resolve({ reading: 'not-a-uuid' }) }));
    expect(pageOf).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
