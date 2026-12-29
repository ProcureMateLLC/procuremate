import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MATE_ASK_EVENT } from '@/lib/chat/ask-event';

const {
  restockAccessMock,
  loadBuyBoardMock,
  getOptimizationModeMock,
  loadCameraHubMock,
  getNavStatsMock,
  requireSessionMock,
  cameraAccessMock,
  cameraPlanAccessMock,
  cameraMonitoringHubMock,
  loadRecordsMock,
  listLocationsMock,
  listBuildingsMock,
  openRequestRows,
  profileRows,
} = vi.hoisted(() => ({
  restockAccessMock: vi.fn(),
  loadBuyBoardMock: vi.fn(),
  getOptimizationModeMock: vi.fn(),
  loadCameraHubMock: vi.fn(),
  getNavStatsMock: vi.fn(),
  requireSessionMock: vi.fn(),
  cameraAccessMock: vi.fn(),
  cameraPlanAccessMock: vi.fn(),
  cameraMonitoringHubMock: vi.fn(),
  loadRecordsMock: vi.fn(),
  listLocationsMock: vi.fn(),
  listBuildingsMock: vi.fn(),
  openRequestRows: { rows: [] as { room_id: string }[] },
  profileRows: { rows: [] as { id: string; name: string | null; email: string }[] },
}));

vi.mock('@/lib/buy/restock-preview-access', () => ({
  restockAccessForSession: restockAccessMock,
}));
vi.mock('@/lib/auth/session', () => ({
  requireSession: requireSessionMock,
}));
vi.mock('@/lib/camera/preview-access', () => ({
  cameraAccessForSession: cameraAccessMock,
}));
vi.mock('@/lib/billing/camera-access', () => ({
  loadCameraPlanAccess: cameraPlanAccessMock,
}));
vi.mock('../../camera/_components/camera-monitoring-hub', () => ({
  CameraMonitoringHub: (props: unknown) => {
    cameraMonitoringHubMock(props);
    return <div data-testid="camera-hub" />;
  },
}));
// Every read Home makes directly (open requests, untargeted items) answers empty,
// except the open requests a test sets.
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      from: (table: string) => {
        const chain: Record<string, unknown> = {};
        for (const method of ['select', 'eq', 'in', 'is', 'or', 'order', 'limit']) {
          chain[method] = () => chain;
        }
        const data =
          table === 'stock_requests'
            ? openRequestRows.rows
            : table === 'users'
              ? profileRows.rows
              : [];
        chain.then = (resolve: (value: unknown) => void) =>
          resolve({ data, error: null, count: data.length });
        return chain;
      },
    }),
}));
vi.mock('@/lib/buy/board-load', () => ({ loadBuyBoard: loadBuyBoardMock }));
vi.mock('@/lib/recommendations/reads', () => ({ getOptimizationMode: getOptimizationModeMock }));
vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadProductRoomRecords: loadRecordsMock,
}));
vi.mock('@/lib/buy/reorder-board', () => ({
  buildReorderBoard: () => ({ buys: [], rebalances: [] }),
  summarizeReorderBoard: () => ({ attention: 5, rooms: 2, buy: 3, move: 2 }),
}));
vi.mock('@/lib/locations/reads', () => ({ listLocations: listLocationsMock }));
vi.mock('@/lib/locations/building-reads', () => ({ listBuildings: listBuildingsMock }));
vi.mock('@/lib/cameras/camera-hub-load', () => ({ loadCameraHub: loadCameraHubMock }));
vi.mock('@/lib/data/nav-stats', () => ({ getNavStats: getNavStatsMock }));
vi.mock('../quick-actions', () => ({ QuickActions: () => null }));
vi.mock('../qr-launcher', () => ({
  QrLauncher: ({ initialOpen }: { initialOpen?: boolean }) => (
    <div data-testid="qr-launcher" data-initial-open={String(Boolean(initialOpen))} />
  ),
}));
vi.mock('@/components/design/mate-search-bar', () => ({
  MateSearchBar: () => <input aria-label="Ask Argus" />,
}));
vi.mock('@/components/camera/camera-inventory-refresh', () => ({
  CameraInventoryRefresh: () => <div data-testid="camera-refresh" />,
}));

import DashboardPage from '../page';

describe('Dashboard — Home surfaces', () => {
  beforeEach(() => {
    requireSessionMock.mockReset();
    cameraAccessMock.mockReset();
    cameraPlanAccessMock.mockReset();
    cameraMonitoringHubMock.mockClear();
    restockAccessMock.mockReset();
    loadBuyBoardMock.mockReset();
    getOptimizationModeMock.mockReset();
    loadCameraHubMock.mockReset();
    getNavStatsMock.mockReset();
    loadRecordsMock.mockReset();
    listLocationsMock.mockReset();
    listBuildingsMock.mockReset();
    openRequestRows.rows = [];
    profileRows.rows = [];
    // No rooms or item rows unless a test sets them.
    loadRecordsMock.mockResolvedValue([]);
    listLocationsMock.mockResolvedValue([]);
    listBuildingsMock.mockResolvedValue([]);
    requireSessionMock.mockResolvedValue({
      userId: 'u1',
      email: 'sam@acme.org',
      organizationId: 'o1',
      organizationName: 'Acme',
      vertical: 'nursing_home',
      role: 'owner',
    });
    cameraAccessMock.mockResolvedValue(false);
    cameraPlanAccessMock.mockResolvedValue({ allowed: true, capacity: 1, allocated: 0 });
    getOptimizationModeMock.mockResolvedValue('smart');
    loadCameraHubMock.mockResolvedValue({
      cameras: [],
      helpers: [],
      totalPendingReviews: 0,
    });
    loadBuyBoardMock.mockResolvedValue({
      cards: [{ state: 'savings', recId: 'r1' }],
      recsById: new Map([['r1', { current_unit_price: 5, suggested_unit_price: 3 }]]),
    });
    // A tracked, non-zero org by default — these tests exercise restock
    // gating, not the empty-org first-run state (see getting-started.test.tsx).
    getNavStatsMock.mockResolvedValue({
      lowStock: 0,
      totalItems: 5,
      totalItemsKnown: true,
      credit: {
        includedMicros: 0,
        includedUsedMicros: 0,
        includedRemainingMicros: 0,
        purchasedRemainingMicros: 0,
        availableMicros: 0,
        pctUsed: 0,
        blocked: false,
      },
    });
  });

  it('withholds the purchases card and the board link from a gated session', async () => {
    restockAccessMock.mockResolvedValue(false);

    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    // A count you cannot act on is a problem shown without its next step.
    expect(screen.queryByText('Purchases to approve')).toBeNull();
    expect(screen.queryByRole('link', { name: /review all/i })).toBeNull();
    expect(document.querySelector('.pm-kpi-grid')).toHaveClass('is-three');
  });

  it('never loads the priced board for a gated session', async () => {
    restockAccessMock.mockResolvedValue(false);

    await DashboardPage({ searchParams: Promise.resolve({}) });

    // Withholding the card must not still pay for the query behind it.
    expect(loadBuyBoardMock).not.toHaveBeenCalled();
    expect(getOptimizationModeMock).not.toHaveBeenCalled();
  });

  it('still loads camera review work when Helper setup is not part of the session', async () => {
    restockAccessMock.mockResolvedValue(false);

    await DashboardPage({ searchParams: Promise.resolve({}) });

    expect(loadCameraHubMock).toHaveBeenCalledTimes(1);
  });

  it('puts one camera hub between the greeting and Argus, including an empty camera list', async () => {
    restockAccessMock.mockResolvedValue(false);

    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const greeting = screen.getByRole('heading', { level: 1 });
    const cameras = screen.getByRole('region', { name: 'Room cameras' });
    const argus = screen.getByRole('textbox', { name: 'Ask Argus' });
    expect(greeting.compareDocumentPosition(cameras) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(cameras.compareDocumentPosition(argus) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(cameras).toHaveAttribute('id', 'cameras');
    expect(screen.getAllByTestId('camera-hub')).toHaveLength(1);
    expect(screen.queryByTestId('camera-refresh')).toBeNull();
    expect(loadCameraHubMock).toHaveBeenCalledOnce();
    expect(cameraMonitoringHubMock.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({
        organizationId: 'o1',
        canManage: true,
        helperSetupEnabled: false,
        monitoringBlocked: false,
        presentation: 'home',
      }),
    );
    // Adding a camera lives inside the hub's compact Home view now; the page
    // itself links to the full camera settings.
    expect(screen.getByRole('link', { name: 'Cameras' })).toHaveAttribute(
      'href',
      '/settings/cameras',
    );
    expect(screen.queryByRole('region', { name: 'Camera attention' })).toBeNull();
  });

  it.each([
    { cameras: [{ id: 'camera-1' }], helpers: [], totalPendingReviews: 0 },
    { cameras: [], helpers: [{ agentId: 'agent-1' }], totalPendingReviews: 0 },
    { cameras: [], helpers: [], totalPendingReviews: 2 },
  ])('refreshes once when cameras, a paired Helper, or review work can change', async (hub) => {
    restockAccessMock.mockResolvedValue(false);
    loadCameraHubMock.mockResolvedValue(hub);

    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getAllByTestId('camera-refresh')).toHaveLength(1);
    expect(loadCameraHubMock).toHaveBeenCalledOnce();
  });

  describe('camera row width (PM-643)', () => {
    const rtsp = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `camera-${index + 1}`,
        state: 'monitoring',
        connectionType: 'rtsp',
      }));

    it.each([
      [0, false],
      [1, false],
      [2, false],
      [3, true],
      [4, false],
      [5, true],
      [6, true],
      [9, true],
      [10, true],
    ])('with %i live camera tiles, widens only the camera row: %s', async (count, wide) => {
      restockAccessMock.mockResolvedValue(false);
      loadCameraHubMock.mockResolvedValue({
        cameras: rtsp(count),
        helpers: [],
        totalPendingReviews: 0,
      });

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      const frame = document.querySelector('.pm-home-frame');
      expect(frame?.classList.contains('has-wide-cameras')).toBe(wide);
      // The 780px column is still the one Home column: greeting, cameras and Argus
      // all sit inside it, and only CSS lets the camera section out.
      const home = frame?.querySelector(':scope > .pm-home');
      expect(home).not.toBeNull();
      expect(home).toContainElement(screen.getByRole('heading', { level: 1 }));
      expect(home).toContainElement(screen.getByRole('region', { name: 'Room cameras' }));
      expect(home).toContainElement(screen.getByRole('textbox', { name: 'Ask Argus' }));
    });

    it('counts the tiles the hub shows, not cameras still being set up or retired', async () => {
      restockAccessMock.mockResolvedValue(false);
      loadCameraHubMock.mockResolvedValue({
        cameras: [
          ...rtsp(4),
          { id: 'setup', state: 'needs_setup', connectionType: 'rtsp' },
          { id: 'webcam', state: 'error', connectionType: 'webcam' },
        ],
        helpers: [],
        totalPendingReviews: 0,
      });

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(document.querySelector('.pm-home-frame')).not.toHaveClass('has-wide-cameras');
    });

    it('keeps the column when the plan pauses monitoring', async () => {
      restockAccessMock.mockResolvedValue(false);
      cameraPlanAccessMock.mockResolvedValue({ allowed: false, capacity: 1, allocated: 6 });
      loadCameraHubMock.mockResolvedValue({
        cameras: rtsp(6),
        helpers: [],
        totalPendingReviews: 0,
      });

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(document.querySelector('.pm-home-frame')).not.toHaveClass('has-wide-cameras');
    });
  });

  it('keeps the existing Argus suggestion dispatch below cameras', async () => {
    restockAccessMock.mockResolvedValue(false);
    render(await DashboardPage({ searchParams: Promise.resolve({}) }));
    const ask = vi.fn();
    window.addEventListener(MATE_ASK_EVENT, ask);
    try {
      fireEvent.click(screen.getByRole('button', { name: "What's low?" }));
      expect(ask).toHaveBeenCalledOnce();
      expect(ask.mock.calls[0]?.[0]).toHaveProperty(
        'detail.prompt',
        'What is low right now and needs restocking?',
      );
    } finally {
      window.removeEventListener(MATE_ASK_EVENT, ask);
    }
  });

  it.each([true, false])(
    'keeps staff camera access read-only (setup enabled: %s)',
    async (enabled) => {
      restockAccessMock.mockResolvedValue(false);
      requireSessionMock.mockResolvedValue({
        email: 'staff@acme.org',
        organizationId: 'o1',
        role: 'staff',
      });
      cameraAccessMock.mockResolvedValue(enabled);

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(cameraMonitoringHubMock.mock.lastCall?.[0]).toEqual(
        expect.objectContaining({ canManage: false, helperSetupEnabled: enabled }),
      );
      expect(screen.queryByRole('link', { name: 'Add camera' })).toBeNull();
      expect(screen.getByRole('textbox', { name: 'Ask Argus' })).toBeVisible();
    },
  );

  it.each([0, 1])(
    'preserves the camera plan pause at capacity %i without hiding Argus',
    async (capacity) => {
      restockAccessMock.mockResolvedValue(false);
      cameraPlanAccessMock.mockResolvedValue({ allowed: false, capacity, allocated: 2 });

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(cameraMonitoringHubMock.mock.lastCall?.[0]).toEqual(
        expect.objectContaining({ monitoringBlocked: true }),
      );
      expect(screen.queryByRole('link', { name: 'Add camera' })).toBeNull();
      expect(screen.getByRole('link', { name: 'View plans' })).toHaveAttribute(
        'href',
        '/settings?tab=billing',
      );
      expect(screen.getByRole('textbox', { name: 'Ask Argus' })).toBeVisible();
    },
  );

  it('sends the critical card to Inventory instead of the board when gated', async () => {
    restockAccessMock.mockResolvedValue(false);

    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    const critical = screen.getByText('Critical — restock now').closest('a');
    expect(critical?.getAttribute('href')).toBe('/inventory');
    const move = screen.getByText('Move instead of buy').closest('a');
    expect(move?.getAttribute('href')).toBe('/inventory?tab=low');
    expect(move?.querySelector('.pm-kpi-num')?.classList.contains('is-violet')).toBe(true);
    expect(screen.getByText('Already in stock elsewhere')).toBeTruthy();
  });

  it('sends each card to its own corner of the board, not all to /buy', async () => {
    restockAccessMock.mockResolvedValue(true);

    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Purchases to approve')).toBeTruthy();
    expect(screen.getByRole('link', { name: /review all/i }).getAttribute('href')).toBe('/buy');
    // Purchases-to-approve owns the plain board; Critical narrows it to the
    // critical facet, so the two cards are not the same destination twice.
    expect(screen.getByText('Purchases to approve').closest('a')?.getAttribute('href')).toBe(
      '/buy',
    );
    expect(screen.getByText('Critical — restock now').closest('a')?.getAttribute('href')).toBe(
      '/buy?filter=critical',
    );
    expect(screen.getByText('Move instead of buy').closest('a')?.getAttribute('href')).toBe(
      '/buy?tab=move',
    );
    expect(document.querySelectorAll('.pm-kpi')).toHaveLength(4);
    expect(document.querySelector('.pm-kpi-grid')).toHaveClass('is-four');
    expect(loadBuyBoardMock).toHaveBeenCalled();
  });

  describe('greeting', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("greets by the profile's first name, on the reader's own clock", async () => {
      restockAccessMock.mockResolvedValue(false);
      // The sign-in email says "sam"; the profile says Alex. The profile wins.
      profileRows.rows = [{ id: 'u1', name: 'Alex Rivera', email: 'sam@acme.org' }];
      // 9 am local. The server used to read its own (UTC) hour here.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 9, 28, 9, 0));

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Good morning, Alex');
    });

    it('falls back to a name from the email when the profile has none', async () => {
      restockAccessMock.mockResolvedValue(false);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(2026, 9, 28, 18, 30));

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Good evening, Sam');
    });
  });

  describe('camera changes in "Needs you today"', () => {
    it('leads with the waiting camera changes, across the whole row', async () => {
      restockAccessMock.mockResolvedValue(true);
      loadCameraHubMock.mockResolvedValue({ cameras: [], helpers: [], totalPendingReviews: 57 });

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      const card = screen.getByText('Camera changes to review').closest('a');
      expect(card).toHaveAttribute('href', '/inventory/review');
      expect(card).toHaveTextContent('57');
      expect(card).toHaveClass('is-lead');
      // First in the grid, and the four counts are all still there after it.
      const cards = document.querySelectorAll('.pm-kpi-grid .pm-kpi');
      expect(cards[0]).toBe(card);
      expect(cards).toHaveLength(5);
    });

    it('says "change" for one', async () => {
      restockAccessMock.mockResolvedValue(false);
      loadCameraHubMock.mockResolvedValue({ cameras: [], helpers: [], totalPendingReviews: 1 });

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.getByText('Camera change to review')).toBeInTheDocument();
    });

    it('shows no review card when nothing waits', async () => {
      restockAccessMock.mockResolvedValue(false);

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.queryByText(/camera changes? to review/i)).toBeNull();
    });

    it('still shows waiting changes on an otherwise empty Home', async () => {
      restockAccessMock.mockResolvedValue(false);
      getNavStatsMock.mockResolvedValue({
        lowStock: 0,
        totalItems: 0,
        totalItemsKnown: true,
        credit: {
          includedMicros: 0,
          includedUsedMicros: 0,
          includedRemainingMicros: 0,
          purchasedRemainingMicros: 0,
          availableMicros: 0,
          pctUsed: 0,
          blocked: false,
        },
      });
      loadCameraHubMock.mockResolvedValue({ cameras: [], helpers: [], totalPendingReviews: 3 });

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.getByText('Needs you today')).toBeInTheDocument();
      expect(screen.getByText('Camera changes to review').closest('a')).toHaveAttribute(
        'href',
        '/inventory/review',
      );
      expect(screen.queryByText('Critical — restock now')).toBeNull();
    });
  });

  it('links Home to the weekly report inside Activity', async () => {
    restockAccessMock.mockResolvedValue(false);

    render(await DashboardPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByRole('link', { name: /weekly activity report/i })).toHaveAttribute(
      'href',
      '/timeline?tab=reports',
    );
  });

  it('passes the QR deep-link signal into the launcher', async () => {
    restockAccessMock.mockResolvedValue(false);

    const tree = await DashboardPage({ searchParams: Promise.resolve({ qr: '1' }) });
    render(tree);

    // The launcher mock is expanded below to expose this prop without coupling
    // the page test to the picker's client-side implementation.
    expect(screen.getByTestId('qr-launcher')).toHaveAttribute('data-initial-open', 'true');
  });

  describe('first run (PM-642, PM-639)', () => {
    function trackedItems(totalItems: number, totalItemsKnown = true) {
      getNavStatsMock.mockResolvedValue({
        lowStock: 0,
        totalItems,
        totalItemsKnown,
        credit: {
          includedMicros: 0,
          includedUsedMicros: 0,
          includedRemainingMicros: 0,
          purchasedRemainingMicros: 0,
          availableMicros: 0,
          pctUsed: 0,
          blocked: false,
        },
      });
    }
    const room = (id: string, name: string) => ({ id, name, buildingId: 'b1', sortOrder: 0 });
    const record = (roomId: string, parExplicit: boolean) => ({ roomId, parExplicit });

    it('shows the getting-started card, without unmeasured cards, when nothing is tracked and there is no room', async () => {
      restockAccessMock.mockResolvedValue(false);
      trackedItems(0);

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.getByText('Add your first items')).toBeTruthy();
      expect(screen.getByRole('link', { name: /add your first item/i })).toHaveAttribute(
        'href',
        '/inventory/new',
      );
      // No promise of surfaces that are not on yet.
      expect(screen.queryByText(/savings|reorder/i)).toBeNull();
      // Figures nothing has measured are not shown.
      expect(screen.queryByText('Needs you today')).toBeNull();
      expect(screen.queryByText('Nothing critical')).toBeNull();
      expect(screen.queryByText('Critical — restock now')).toBeNull();
      expect(screen.queryByRole('link', { name: /weekly activity report/i })).toBeNull();
      // Cameras and Argus stay.
      expect(screen.getByRole('region', { name: 'Room cameras' })).toHaveAttribute(
        'data-tour',
        'home-cameras',
      );
      expect(screen.getByRole('textbox', { name: 'Ask Argus' })).toBeVisible();
    });

    it('keeps the open requests card on an empty Home when there are open requests', async () => {
      // A room-QR guest can ask in free text before anything is tracked.
      restockAccessMock.mockResolvedValue(false);
      trackedItems(0);
      openRequestRows.rows = [{ room_id: 'r1' }, { room_id: 'r1' }];

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.getByText('Needs you today')).toBeInTheDocument();
      const requests = screen.getByText('Open requests').closest('a');
      expect(requests).toHaveAttribute('href', '/requests');
      expect(requests).toHaveTextContent('2');
      expect(screen.queryByText('Critical — restock now')).toBeNull();
      expect(screen.queryByText('Move instead of buy')).toBeNull();
      expect(screen.queryByRole('link', { name: /weekly activity report/i })).toBeNull();
    });

    it('keeps the cards when the tracked-item count could not be read', async () => {
      restockAccessMock.mockResolvedValue(false);
      // A genuinely stocked org whose count query errored: totalItems collapses
      // to 0, but totalItemsKnown says so — must not read as an empty org.
      trackedItems(0, false);

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.queryByText('Add your first items')).toBeNull();
      expect(screen.getByText('Needs you today')).toBeInTheDocument();
      expect(screen.getByText('Critical — restock now')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /weekly activity report/i })).toBeInTheDocument();
    });

    it('lists the rooms still to stock instead of the generic card once rooms exist', async () => {
      restockAccessMock.mockResolvedValue(false);
      trackedItems(0);
      listLocationsMock.mockResolvedValue([
        room('r1', 'Kitchen'),
        room('r2', 'Pantry'),
        room('u', 'Unassigned'),
      ]);
      loadCameraHubMock.mockResolvedValue({
        cameras: [
          {
            id: 'c1',
            state: 'monitoring',
            connectionType: 'rtsp',
            room: { id: 'r2', name: 'Pantry' },
          },
        ],
        helpers: [],
        totalPendingReviews: 0,
      });

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      const card = screen.getByRole('region', { name: 'Rooms still to stock' });
      expect(card).toHaveTextContent('Kitchen');
      expect(card).toHaveTextContent('Pantry');
      expect(card).not.toHaveTextContent('Unassigned');
      expect(screen.getByRole('link', { name: 'Add items to Kitchen' })).toHaveAttribute(
        'href',
        '/locations/r1?action=snap',
      );
      expect(card).toHaveTextContent('Camera connected');
      expect(screen.queryByText('Add your first items')).toBeNull();
      expect(screen.queryByText('Needs you today')).toBeNull();
    });

    it('lists only the empty rooms in a stocked workspace, beside the cards', async () => {
      restockAccessMock.mockResolvedValue(false);
      trackedItems(3);
      listLocationsMock.mockResolvedValue([room('r1', 'Kitchen'), room('r2', 'Pantry')]);
      loadRecordsMock.mockResolvedValue([record('r1', true), record('r1', false)]);

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      const card = screen.getByRole('region', { name: 'Rooms still to stock' });
      expect(card).toHaveTextContent('Pantry');
      expect(card).not.toHaveTextContent('Kitchen');
      expect(screen.getByText('Needs you today')).toBeInTheDocument();
    });

    it('never shows staff an add button the room page would refuse', async () => {
      restockAccessMock.mockResolvedValue(false);
      requireSessionMock.mockResolvedValue({
        email: 'staff@acme.org',
        organizationId: 'o1',
        role: 'staff',
      });
      trackedItems(0);
      listLocationsMock.mockResolvedValue([room('r1', 'Kitchen')]);

      render(await DashboardPage({ searchParams: Promise.resolve({}) }));

      expect(screen.queryByRole('region', { name: 'Rooms still to stock' })).toBeNull();
      expect(screen.queryByRole('link', { name: /Add items to/ })).toBeNull();
    });

    it.each([true, false])(
      'says targets are not configured when items exist but none has a target (restock %s)',
      async (restockEnabled) => {
        restockAccessMock.mockResolvedValue(restockEnabled);
        trackedItems(2);
        listLocationsMock.mockResolvedValue([room('r1', 'Kitchen')]);
        loadRecordsMock.mockResolvedValue([record('r1', false), record('r1', false)]);

        render(await DashboardPage({ searchParams: Promise.resolve({}) }));

        expect(screen.queryByText('Nothing critical')).toBeNull();
        const critical = screen.getByText('Critical — restock now').closest('a');
        expect(critical).toHaveTextContent('Targets not configured');
        expect(critical).toHaveAttribute('href', '/inventory');
      },
    );

    it('keeps the KPI cards free of hint hooks nothing points at', async () => {
      restockAccessMock.mockResolvedValue(true);
      render(await DashboardPage({ searchParams: Promise.resolve({}) }));
      for (const card of document.querySelectorAll('.pm-kpi')) {
        expect(card).not.toHaveAttribute('data-tour');
      }
    });
  });
});
