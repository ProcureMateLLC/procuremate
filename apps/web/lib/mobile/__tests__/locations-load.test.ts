import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMobileLocations } from '../locations-load';

const loadLocationItemsMock = vi.hoisted(() => vi.fn());
const listBuildingsMock = vi.hoisted(() => vi.fn());
const loadItemVerdictsMock = vi.hoisted(() => vi.fn());
const buildLocationRollupsMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/locations/load', () => ({
  loadLocationItems: loadLocationItemsMock,
}));
vi.mock('@/lib/locations/building-reads', () => ({
  listBuildings: listBuildingsMock,
}));
vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadItemVerdicts: loadItemVerdictsMock,
}));
vi.mock('@/lib/locations/aggregate', () => ({
  buildLocationRollups: buildLocationRollupsMock,
}));

beforeEach(() => {
  vi.clearAllMocks();
  loadLocationItemsMock.mockResolvedValue({ items: [], locations: [] });
  listBuildingsMock.mockResolvedValue([]);
  loadItemVerdictsMock.mockResolvedValue(new Map());
  buildLocationRollupsMock.mockReturnValue([]);
});

describe('loadMobileLocations', () => {
  it('loads shared location data once and derives rollups from the shared verdict engine', async () => {
    const sb = { from: vi.fn() };
    const items = [{ id: 'item-1' }];
    const locations = [
      {
        id: 'room-1',
        name: 'Supply',
        buildingId: 'building-1',
        sortOrder: 0,
        cameraIds: [],
        cameraLive: false,
      },
    ];
    const buildings = [
      {
        id: 'building-1',
        name: 'Main',
        address: null,
        sortOrder: 0,
        roomCount: 1,
      },
    ];
    const verdicts = new Map([['item-1', 'move']]);
    const rollups = [
      {
        locationId: 'room-1',
        name: 'Supply',
        cameraLive: false,
        itemCount: 1,
        belowParCount: 1,
        criticalCount: 0,
        moveCount: 1,
        lowCount: 0,
        parSet: 1,
        parTotal: 1,
        worst: 'low',
      },
    ];
    loadLocationItemsMock.mockResolvedValue({ items, locations });
    listBuildingsMock.mockResolvedValue(buildings);
    loadItemVerdictsMock.mockResolvedValue(verdicts);
    buildLocationRollupsMock.mockReturnValue(rollups);

    await loadMobileLocations(sb as never, 'org-1');

    expect(loadLocationItemsMock).toHaveBeenCalledTimes(1);
    expect(loadLocationItemsMock).toHaveBeenCalledWith(sb, 'org-1');
    expect(listBuildingsMock).toHaveBeenCalledWith(sb, 'org-1');
    expect(loadItemVerdictsMock).toHaveBeenCalledWith(sb, 'org-1');
    expect(buildLocationRollupsMock).toHaveBeenCalledWith(items, locations, verdicts);
  });

  it('propagates shared loader failures', async () => {
    loadLocationItemsMock.mockRejectedValue(new Error('changes unavailable'));

    await expect(loadMobileLocations({ from: vi.fn() } as never, 'org-1')).rejects.toThrow(
      'changes unavailable',
    );
  });
});
