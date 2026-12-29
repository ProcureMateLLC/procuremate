import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as InventoryReads from '@/lib/inventory/reads';

const {
  session,
  client,
  liveRows,
  categories,
  locations,
  agentReviews,
  webcamReviews,
  agentPanel,
  addItemSheet,
  autonomousMode,
} = vi.hoisted(() => ({
  session: vi.fn(),
  client: vi.fn(),
  liveRows: vi.fn(),
  categories: vi.fn(),
  locations: vi.fn(),
  agentReviews: vi.fn(),
  webcamReviews: vi.fn(),
  agentPanel: vi.fn(),
  addItemSheet: vi.fn(),
  autonomousMode: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ requireSession: session }));
vi.mock('@/lib/supabase/server', () => ({ createClient: client }));
vi.mock('@/lib/cameras/autonomous-mode-load', () => ({ loadAutonomousMode: autonomousMode }));
vi.mock('@/lib/inventory/reads', async (importOriginal) => ({
  // The real row mapper: the page and the phone's card extras share it.
  reviewCardItemOf: (await importOriginal<typeof InventoryReads>()).reviewCardItemOf,
  listLiveInventoryRows: liveRows,
  listInventoryCategories: categories,
  getPendingInferenceReviewPageForOrg: agentReviews,
  getPendingDetectionsForOrg: webcamReviews,
}));
vi.mock('@/lib/locations/reads', () => ({ listLocations: locations }));
vi.mock('@/components/inventory/agent-detections-panel', () => ({
  AgentDetectionsPanel: agentPanel,
}));
vi.mock('@/components/inventory/add-item-sheet', () => ({ AddItemSheet: addItemSheet }));
vi.mock('@/components/inventory/needs-review-modal', () => ({ NeedsReviewModal: () => null }));
vi.mock('@/components/camera/camera-inventory-refresh', () => ({
  CameraInventoryRefresh: () => null,
}));

import CameraReviewPage from '../page';

const CAMERA_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const RESULT_ID = '33333333-3333-4333-8333-333333333333';
const EMPTY_AGENT_REVIEWS = {
  reviews: [],
  page: 1,
  pageSize: 20,
  total: 0,
  photoTotal: 0,
  cameras: [],
  mayHaveMore: false,
};
const DETECTION = {
  cameraEventId: 'event-1',
  inventoryItemId: ITEM_ID,
  quantity: -1,
  confidence: 0.8,
  triggeredAt: '2026-09-20T12:00:00Z',
  snapshotUrl: 'https://example.test/snapshot.jpg',
  detectionIndex: 0,
};
const LIVE_ROWS = [
  {
    id: ITEM_ID,
    display_name: 'Paper towels',
    category: 'Supplies',
    room_id: 'room-1',
    unit: ' roll ',
    quantity_on_hand: 12,
    created_at: '2026-09-01T00:00:00Z',
    canonical: { unit_of_measure: 'each' },
  },
  {
    id: 'item-2',
    display_name: 'Bleach',
    category: 'Cleaning',
    room_id: 'room-2',
    unit: null,
    quantity_on_hand: 1,
    created_at: '2026-09-01T00:00:00Z',
    canonical: { unit_of_measure: 'bottle' },
  },
  {
    id: 'item-3',
    display_name: 'Gauze',
    category: 'Supplies',
    room_id: 'room-3',
    unit: '  ',
    quantity_on_hand: 3,
    created_at: '2026-09-02T00:00:00Z',
    // PostgREST answers a to-one embed with an object; the untyped client calls it a list.
    canonical: [{ unit_of_measure: ' box ' }],
  },
];

beforeEach(() => {
  session.mockResolvedValue({ organizationId: 'org-1', userId: 'user-1', role: 'manager' });
  client.mockResolvedValue({});
  autonomousMode.mockResolvedValue({ enabled: false });
  liveRows.mockImplementation(
    (_sb: unknown, _org: string, scope: { roomIds?: string[]; ids?: string[] }) =>
      Promise.resolve(
        LIVE_ROWS.filter((row) =>
          scope.ids ? scope.ids.includes(row.id) : (scope.roomIds ?? []).includes(row.room_id),
        ),
      ),
  );
  categories.mockResolvedValue(['Cleaning', 'Supplies']);
  locations.mockResolvedValue([
    { id: 'room-1', name: 'Supply room' },
    { id: 'room-2', name: 'Janitor closet' },
    { id: 'room-3', name: 'Clinic' },
  ]);
  agentReviews.mockResolvedValue(EMPTY_AGENT_REVIEWS);
  webcamReviews.mockResolvedValue({});
  agentPanel.mockImplementation(({ total }: { total: number }) => (
    <div>{total ? 'Agent reviews' : 'No pending agent reviews'}</div>
  ));
  addItemSheet.mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CameraReviewPage webcam reviews', () => {
  it('opens retained webcam photos through the existing item modal and camera filter', async () => {
    webcamReviews.mockResolvedValue({ [ITEM_ID]: [DETECTION] });
    agentReviews.mockResolvedValue({ ...EMPTY_AGENT_REVIEWS, page: 2 });

    render(
      await CameraReviewPage({
        searchParams: Promise.resolve({ camera: CAMERA_ID, reviewPage: '2' }),
      }),
    );

    const link = screen.getByRole('link', { name: 'Review Paper towels' });
    const destination = new URL(link.getAttribute('href')!, 'https://example.test');
    expect(destination.pathname).toBe('/inventory/review');
    expect(destination.searchParams.get('review')).toBe(ITEM_ID);
    expect(destination.searchParams.get('camera')).toBe(CAMERA_ID);
    expect(destination.searchParams.get('detectionIndex')).toBe('0');
    expect(destination.searchParams.get('reviewPage')).toBe('2');
    expect(webcamReviews).toHaveBeenCalledWith(await client(), 'org-1', CAMERA_ID);
    expect(liveRows).toHaveBeenCalledWith(await client(), 'org-1', { ids: [ITEM_ID] });
    expect(screen.getByText(/Supply room/)).toBeVisible();
    expect(screen.queryByText(/Nothing waiting/)).not.toBeInTheDocument();
    expect(agentPanel).not.toHaveBeenCalled();
  });

  it('shows both review sources when both have work', async () => {
    webcamReviews.mockResolvedValue({ [ITEM_ID]: [DETECTION] });
    agentReviews.mockResolvedValue({ ...EMPTY_AGENT_REVIEWS, total: 1 });

    render(await CameraReviewPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByRole('link', { name: 'Review Paper towels' })).toBeVisible();
    expect(screen.getByText('Agent reviews')).toBeVisible();
  });

  it('keeps the shared empty state when neither source has an actionable item', async () => {
    webcamReviews.mockResolvedValue({ 'removed-item': [DETECTION] });

    render(await CameraReviewPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText(/Nothing waiting/)).toBeVisible();
    expect(screen.getByText('No pending agent reviews')).toBeVisible();
    expect(screen.queryByRole('link', { name: /Review Paper towels/ })).not.toBeInTheDocument();
  });

  it('ignores an invalid camera filter for both the read and the review link', async () => {
    webcamReviews.mockResolvedValue({ [ITEM_ID]: [DETECTION] });

    render(await CameraReviewPage({ searchParams: Promise.resolve({ camera: 'invalid' }) }));

    expect(webcamReviews).toHaveBeenCalledWith(await client(), 'org-1', undefined);
    const link = screen.getByRole('link', { name: 'Review Paper towels' });
    const destination = new URL(link.getAttribute('href')!, 'https://example.test');
    expect(destination.searchParams.has('camera')).toBe(false);
  });
});

describe('CameraReviewPage queue read failure', () => {
  it.each([
    { camera: undefined, reloadHref: '/inventory/review' },
    { camera: CAMERA_ID, reloadHref: `/inventory/review?camera=${CAMERA_ID}` },
    { camera: 'invalid', reloadHref: '/inventory/review' },
  ])(
    'shows a reload action instead of an empty queue for camera $camera',
    async ({ camera, reloadHref }) => {
      agentReviews.mockResolvedValue({ ...EMPTY_AGENT_REVIEWS, readFailed: true });

      render(await CameraReviewPage({ searchParams: Promise.resolve({ camera }) }));

      expect(screen.getByRole('heading', { level: 1, name: 'Review changes' })).toBeVisible();
      expect(screen.getByText('Camera changes could not load.')).toBeVisible();
      expect(screen.getByRole('alert')).toHaveTextContent('Camera changes could not load');
      expect(
        screen.getByRole('heading', { level: 3, name: 'Camera changes could not load' }),
      ).toBeVisible();
      expect(screen.getByText('Nothing was changed. Reload this page in a minute.')).toBeVisible();
      expect(screen.getByRole('link', { name: 'Reload' })).toHaveAttribute('href', reloadHref);
      expect(
        screen.queryByText(/Nothing waiting|Nothing needs your attention|No pending agent reviews/),
      ).not.toBeInTheDocument();
      expect(agentPanel).not.toHaveBeenCalled();
    },
  );

  it('keeps available webcam photos while replacing the failed inference panel', async () => {
    webcamReviews.mockResolvedValue({ [ITEM_ID]: [DETECTION] });
    agentReviews.mockResolvedValue({ ...EMPTY_AGENT_REVIEWS, total: 1, readFailed: true });

    render(await CameraReviewPage({ searchParams: Promise.resolve({ camera: CAMERA_ID }) }));

    expect(screen.getByRole('link', { name: 'Review Paper towels' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('Camera changes could not load');
    expect(screen.getByText('Camera changes could not load.')).toBeVisible();
    expect(agentPanel).not.toHaveBeenCalled();
    expect(
      screen.queryByText(/Nothing waiting|Nothing needs your attention/),
    ).not.toBeInTheDocument();
  });
});

describe('CameraReviewPage with autonomous mode (PM-497)', () => {
  const waiting = { ...EMPTY_AGENT_REVIEWS, total: 2 };
  const header =
    'Clear changes update counts automatically; these need you to check the item, package or count.';

  it('says in one sentence why these still need a person', async () => {
    autonomousMode.mockResolvedValue({ enabled: true });
    agentReviews.mockResolvedValue(waiting);

    render(await CameraReviewPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText(header)).toBeVisible();
    expect(autonomousMode).toHaveBeenCalledWith(await client(), 'org-1');
    expect(agentPanel.mock.calls[0]![0]).toMatchObject({ autoApplyEnabled: true });
  });

  it('keeps the usual header while the mode is off or unreadable', async () => {
    agentReviews.mockResolvedValue(waiting);
    render(await CameraReviewPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(/^Oldest first\./)).toBeVisible();
    expect(agentPanel.mock.calls[0]![0]).toMatchObject({ autoApplyEnabled: false });
    cleanup();

    autonomousMode.mockResolvedValue(null);
    render(await CameraReviewPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(/^Oldest first\./)).toBeVisible();
    expect(screen.queryByText(header)).not.toBeInTheDocument();
  });

  it('keeps the empty-queue header when nothing waits', async () => {
    autonomousMode.mockResolvedValue({ enabled: true });
    render(await CameraReviewPage({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(/Nothing waiting/)).toBeVisible();
    expect(screen.queryByText(header)).not.toBeInTheDocument();
  });
});

describe('CameraReviewPage camera questions', () => {
  const question = (resultId: string, roomId: string | null) => ({ resultId, roomId });

  it('offers as answers every live item in the rooms this page asks about, and only those', async () => {
    agentReviews.mockResolvedValue({
      ...EMPTY_AGENT_REVIEWS,
      total: 3,
      reviews: [question('r-1', 'room-1'), question('r-2', 'room-3'), question('r-3', null)],
    });

    render(await CameraReviewPage({ searchParams: Promise.resolve({}) }));

    expect(liveRows).toHaveBeenCalledWith(await client(), 'org-1', {
      roomIds: ['room-1', 'room-3'],
    });
    const { items } = agentPanel.mock.calls[0]![0] as { items: unknown[] };
    // Each answer carries the unit its count is in as the camera gate reads it
    // (the room unit, else the shared product's), when it was added and its count.
    expect(items).toEqual([
      {
        id: 'item-3',
        name: 'Gauze',
        roomId: 'room-3',
        roomName: 'Clinic',
        unit: 'box',
        createdAt: '2026-09-02T00:00:00Z',
        quantityOnHand: 3,
      },
      {
        id: ITEM_ID,
        name: 'Paper towels',
        roomId: 'room-1',
        roomName: 'Supply room',
        unit: 'roll',
        createdAt: '2026-09-01T00:00:00Z',
        quantityOnHand: 12,
      },
    ]);
    // The org's categories are read only for the add sheet.
    expect(categories).not.toHaveBeenCalled();
  });

  it('returns from the add sheet to the question that asked', async () => {
    agentReviews.mockResolvedValue({ ...EMPTY_AGENT_REVIEWS, page: 2, total: 12 });

    render(
      await CameraReviewPage({
        searchParams: Promise.resolve({
          add: '1',
          reviewRoom: 'room-1',
          reviewResult: RESULT_ID,
          reviewPage: '2',
          camera: CAMERA_ID,
        }),
      }),
    );

    const props = addItemSheet.mock.calls[0]![0] as {
      returnHref: string;
      categoryOptions: string[];
      lockedRoom?: { id: string; name: string };
    };
    expect(props.returnHref).toBe(
      `/inventory/review?reviewPage=2&camera=${CAMERA_ID}#camera-review-${RESULT_ID}`,
    );
    expect(props.lockedRoom).toEqual({ id: 'room-1', name: 'Supply room' });
    expect(props.categoryOptions).toEqual(['Cleaning', 'Supplies']);
  });

  it('drops a malformed question id instead of writing it into the return link', async () => {
    render(
      await CameraReviewPage({
        searchParams: Promise.resolve({ add: '1', reviewResult: 'x"><script>' }),
      }),
    );

    const props = addItemSheet.mock.calls[0]![0] as { returnHref: string };
    expect(props.returnHref).toBe('/inventory/review?reviewPage=1');
  });
});
