import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SetTargetLevelsDialog } from '../set-target-levels-dialog';
import type { ParSeedSummary } from '@/lib/par/seed-pars-load';

const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: refreshMock }),
}));

const successMock = vi.fn();
const errorToastMock = vi.fn();
vi.mock('@/components/ui/toast', () => ({
  useToast: () => ({ success: successMock, error: errorToastMock }),
}));

const reviewSummary: ParSeedSummary = {
  needsVolume: false,
  activityPrompt: 'How many residents do you care for?',
  applied: 0,
  planned: 2,
  skippedOperatorRows: 1,
  unmatchedLines: [],
  unmatchedItems: 3,
  lines: [
    {
      itemRowId: 'i-1',
      productName: 'Exam gloves',
      roomName: 'Main supply room',
      currentQuantity: 5,
      currentReorderPoint: null,
      proposedReorderPoint: 84,
    },
    {
      itemRowId: 'i-2',
      productName: 'Exam gloves',
      roomName: 'Floor 2 storage',
      currentQuantity: 1,
      currentReorderPoint: 2,
      proposedReorderPoint: 28,
    },
  ],
};

const needsVolumeSummary: ParSeedSummary = {
  ...reviewSummary,
  needsVolume: true,
  planned: 0,
  skippedOperatorRows: 0,
  unmatchedItems: 0,
  lines: [],
};

/** Queue of dry-run answers; other endpoints answer by URL. */
let dryRunAnswers: ParSeedSummary[] = [];
const fetchMock = vi.fn();

function envelope(data: unknown) {
  return { ok: true, json: () => Promise.resolve({ ok: true, data }) };
}

beforeEach(() => {
  refreshMock.mockReset();
  successMock.mockReset();
  errorToastMock.mockReset();
  fetchMock.mockReset();
  dryRunAnswers = [];
  globalThis.fetch = fetchMock as never;
  fetchMock.mockImplementation((url: string, init?: { body?: string }) => {
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (url === '/api/par/seed-recommended' && body.dryRun === true) {
      return Promise.resolve(envelope(dryRunAnswers.shift() ?? reviewSummary));
    }
    if (url === '/api/par/seed-recommended') {
      return Promise.resolve(envelope({ ...reviewSummary, applied: 2 }));
    }
    if (url === '/api/par/volume') {
      return Promise.resolve(envelope({ dailyVolume: 120, operationUnit: 'residents' }));
    }
    if (url === '/api/inventory/bulk') {
      return Promise.resolve(envelope({ updated: 1 }));
    }
    return Promise.resolve({ ok: false, json: () => Promise.resolve(null) });
  });
});

describe('<SetTargetLevelsDialog>', () => {
  it('renders the dry-run plan — product, room, on hand, proposed — with a calm summary', async () => {
    dryRunAnswers = [reviewSummary];
    render(<SetTargetLevelsDialog onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('Exam gloves')).toBeTruthy());
    expect(screen.getByText('Main supply room')).toBeTruthy();
    expect(screen.getByText('5 on hand')).toBeTruthy();
    expect(screen.getByText('target now 2')).toBeTruthy();
    expect(screen.getByLabelText('Target for Exam gloves in Main supply room')).toHaveProperty(
      'value',
      '84',
    );
    expect(screen.getByText(/2 items get a suggested target/)).toBeTruthy();
    expect(screen.getByText(/1 stays as you set it/)).toBeTruthy();
    expect(screen.getByText(/3 we don't recognize are left alone/)).toBeTruthy();
  });

  it('applies untouched lines via the seeder and edited lines via the operator PATCH', async () => {
    dryRunAnswers = [reviewSummary];
    const onClose = vi.fn();
    render(<SetTargetLevelsDialog onClose={onClose} />);
    await waitFor(() => expect(screen.getByText('Exam gloves')).toBeTruthy());

    // The operator adjusts one number — that line becomes an operator choice.
    fireEvent.change(screen.getByLabelText('Target for Exam gloves in Floor 2 storage'), {
      target: { value: '30' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply targets' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    const calls = fetchMock.mock.calls.map(
      (c) => [c[0], c[1] ? JSON.parse((c[1] as { body: string }).body) : null] as const,
    );
    // dry run, then the recommended pass, then the operator PATCH — in order.
    expect(calls[1]![0]).toBe('/api/par/seed-recommended');
    expect(calls[1]![1]).toEqual({});
    expect(calls[2]![0]).toBe('/api/inventory/bulk');
    expect((fetchMock.mock.calls[2]![1] as { method: string }).method).toBe('PATCH');
    expect(calls[2]![1]).toEqual({
      action: 'set_reorder_points',
      pairs: [{ id: 'i-2', reorder_point: 30 }],
    });
    expect(successMock).toHaveBeenCalledWith('Target levels set for 2 items');
    expect(refreshMock).toHaveBeenCalled();
  });

  it('skips the operator PATCH entirely when nothing was edited', async () => {
    dryRunAnswers = [reviewSummary];
    const onClose = vi.fn();
    render(<SetTargetLevelsDialog onClose={onClose} />);
    await waitFor(() => expect(screen.getByText('Exam gloves')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Apply targets' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.some((c) => c[0] === '/api/inventory/bulk')).toBe(false);
  });

  it('asks the one volume question first when the org never gave one', async () => {
    dryRunAnswers = [needsVolumeSummary, reviewSummary];
    render(<SetTargetLevelsDialog onClose={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByText('How many residents do you care for?')).toBeTruthy(),
    );
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    // Volume saved, then the plan re-runs and lands on the review step.
    await waitFor(() => expect(screen.getByText('Exam gloves')).toBeTruthy());
    const volumeCall = fetchMock.mock.calls.find((c) => c[0] === '/api/par/volume');
    expect(volumeCall).toBeDefined();
    expect(JSON.parse((volumeCall![1] as { body: string }).body)).toEqual({ dailyVolume: 120 });
  });

  it('closes without writing anything', async () => {
    dryRunAnswers = [reviewSummary];
    const onClose = vi.fn();
    render(<SetTargetLevelsDialog onClose={onClose} />);
    await waitFor(() => expect(screen.getByText('Exam gloves')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    // Only the dry run ever went out.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
