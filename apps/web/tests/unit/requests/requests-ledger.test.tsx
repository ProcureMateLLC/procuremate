import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { RequestsLedger } from '@/components/requests/requests-ledger';
import { relativeAge } from '@/lib/requests/relative-age';
import type { HubRunGroup, HubRunRequestLine } from '@/lib/requests/hub-run';

const line = (
  over: Partial<HubRunRequestLine> & Pick<HubRunRequestLine, 'requestId'>,
): HubRunRequestLine => ({
  source: 'request',
  productKey: 'soap',
  productName: 'Soap',
  toRoomId: 'north-supply',
  toRoomName: 'Supply Room',
  toBuildingId: 'north',
  toBuildingName: 'North House',
  quantity: 12,
  requestedQuantity: 12,
  hubAvailable: 40,
  shortfall: 0,
  approvable: true,
  fromItemId: 'item-1',
  requestedBy: 'Maria Santos',
  requestedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  ...over,
});

const group = (over: Partial<HubRunGroup> = {}): HubRunGroup => {
  const lines = over.lines ?? [line({ requestId: 'r1' })];
  return {
    key: 'north',
    label: 'North House',
    toBuildingId: 'north',
    toBuildingName: 'North House',
    lines,
    waiting: lines.length,
    approvableCount: lines.filter((l) => l.approvable).length,
    oldestRequestedAt: lines[0]?.requestedAt ?? new Date().toISOString(),
    ...over,
  };
};

const noop = () => {};

const shortLine = (over: Partial<HubRunRequestLine> = {}) =>
  line({
    requestId: 'r1',
    hubAvailable: 0,
    shortfall: 12,
    approvable: false,
    quantity: 0,
    fromItemId: null,
    ...over,
  });

/** Open the deny sheet for the first row and hand back its dialog. */
async function openDeny(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  return screen.getByRole('dialog');
}

describe('RequestsLedger', () => {
  it('names who asked and what they asked for', () => {
    render(
      <RequestsLedger groups={[group()]} onApprove={noop} onDeny={noop} onBuyInstead={noop} />,
    );
    expect(screen.getByText('North House')).toBeInTheDocument();
    expect(screen.getByText(/Maria Santos/)).toBeInTheDocument();
    expect(screen.getByText(/Soap/)).toBeInTheDocument();
  });

  it('shows your own stock so the call needs no digging', () => {
    render(
      <RequestsLedger groups={[group()]} onApprove={noop} onDeny={noop} onBuyInstead={noop} />,
    );
    expect(screen.getByText('You have 40')).toBeInTheDocument();
  });

  it('approves in one click', async () => {
    const onApprove = vi.fn();
    render(
      <RequestsLedger groups={[group()]} onApprove={onApprove} onDeny={noop} onBuyInstead={noop} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith(['r1']));
  });

  it('offers to buy instead of stranding an ask you cannot cover', async () => {
    const onBuyInstead = vi.fn();
    const short = shortLine();
    render(
      <RequestsLedger
        groups={[group({ lines: [short], approvableCount: 0 })]}
        onApprove={noop}
        onDeny={noop}
        onBuyInstead={onBuyInstead}
      />,
    );

    expect(screen.getByText("You're out")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Buy instead' }));
    await waitFor(() => expect(onBuyInstead).toHaveBeenCalledWith(short));
  });

  it('treats a part-coverable ask as one to buy, not one to half-fill', () => {
    render(
      <RequestsLedger
        groups={[
          group({ lines: [shortLine({ hubAvailable: 5, shortfall: 7 })], approvableCount: 0 }),
        ]}
        onApprove={noop}
        onDeny={noop}
        onBuyInstead={noop}
      />,
    );
    expect(screen.getByText('You have 5 of 12')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Buy instead' })).toBeInTheDocument();
  });

  it('approves a whole building at once, skipping what it cannot cover', async () => {
    const onApprove = vi.fn();
    const a = line({ requestId: 'a' });
    const b = line({ requestId: 'b', productKey: 'gloves' });
    const short = line({ requestId: 'short', approvable: false, hubAvailable: 0, shortfall: 12 });
    render(
      <RequestsLedger
        groups={[group({ lines: [a, b, short], waiting: 3, approvableCount: 2 })]}
        onApprove={onApprove}
        onDeny={noop}
        onBuyInstead={noop}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approve all 2' }));
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith(['a', 'b']));
  });

  it('offers no approve-all when nothing in the group can be covered', () => {
    render(
      <RequestsLedger
        groups={[group({ lines: [shortLine()], approvableCount: 0 })]}
        onApprove={noop}
        onDeny={noop}
        onBuyInstead={noop}
      />,
    );
    expect(screen.queryByRole('button', { name: /Approve all/ })).not.toBeInTheDocument();
  });

  it('offers no approve-all for a single ask — that is just the row button again', () => {
    render(
      <RequestsLedger
        groups={[group({ lines: [line({ requestId: 'only' })], waiting: 1, approvableCount: 1 })]}
        onApprove={noop}
        onDeny={noop}
        onBuyInstead={noop}
      />,
    );
    expect(screen.queryByRole('button', { name: /Approve all/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('collapses a building so a long queue stays workable', () => {
    render(
      <RequestsLedger groups={[group()]} onApprove={noop} onDeny={noop} onBuyInstead={noop} />,
    );
    fireEvent.click(screen.getByRole('button', { expanded: true }));
    expect(screen.queryByText(/Maria Santos/)).not.toBeInTheDocument();
  });

  it('leads with whoever has waited longest', () => {
    const older = group({
      key: 'south',
      label: 'South Annex',
      lines: [line({ requestId: 'old', requestedBy: 'Alex Stone' })],
      oldestRequestedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    });
    render(
      <RequestsLedger
        groups={[older, group()]}
        onApprove={noop}
        onDeny={noop}
        onBuyInstead={noop}
      />,
    );
    expect(screen.getAllByRole('heading', { level: 2 })[0]).toHaveTextContent('South Annex');
  });
});

describe('deny needs a reason', () => {
  it('will not send a denial with nothing said', async () => {
    const onDeny = vi.fn();
    render(
      <RequestsLedger groups={[group()]} onApprove={noop} onDeny={onDeny} onBuyInstead={noop} />,
    );
    const dialog = await openDeny();

    expect(within(dialog).getByRole('button', { name: /Deny & send reason/ })).toBeDisabled();
    // A dead button with no explanation is its own small dead end.
    expect(within(dialog).getByText(/Say why first/)).toBeInTheDocument();
    expect(onDeny).not.toHaveBeenCalled();
  });

  it('sends the reason the approver chose', async () => {
    const onDeny = vi.fn();
    render(
      <RequestsLedger groups={[group()]} onApprove={noop} onDeny={onDeny} onBuyInstead={noop} />,
    );
    const dialog = await openDeny();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Out of stock here' }));
    fireEvent.click(within(dialog).getByRole('button', { name: /Deny & send reason/ }));

    await waitFor(() => expect(onDeny).toHaveBeenCalledWith('r1', 'Out of stock here'));
  });

  it('lets the approver say it in their own words', async () => {
    const onDeny = vi.fn();
    render(
      <RequestsLedger groups={[group()]} onApprove={noop} onDeny={onDeny} onBuyInstead={noop} />,
    );
    const dialog = await openDeny();

    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: 'Saving these for the weekend intake' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Deny & send reason/ }));

    await waitFor(() =>
      expect(onDeny).toHaveBeenCalledWith('r1', 'Saving these for the weekend intake'),
    );
  });

  it('does not count whitespace as a reason', async () => {
    render(
      <RequestsLedger groups={[group()]} onApprove={noop} onDeny={noop} onBuyInstead={noop} />,
    );
    const dialog = await openDeny();

    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: '   ' } });
    expect(within(dialog).getByRole('button', { name: /Deny & send reason/ })).toBeDisabled();
  });

  it('tells the approver who they are answering', async () => {
    render(
      <RequestsLedger groups={[group()]} onApprove={noop} onDeny={noop} onBuyInstead={noop} />,
    );
    const dialog = await openDeny();
    expect(within(dialog).getByText(/Maria Santos asked for/)).toBeInTheDocument();
  });
});

describe('relativeAge', () => {
  const now = new Date('2026-07-15T12:00:00.000Z');

  it('reads in the coarsest unit that is still true', () => {
    expect(relativeAge('2026-07-15T11:58:00.000Z', now)).toBe('2m');
    expect(relativeAge('2026-07-15T10:00:00.000Z', now)).toBe('2h');
    expect(relativeAge('2026-07-13T12:00:00.000Z', now)).toBe('2d');
  });

  it('does not claim a wait that has not happened', () => {
    expect(relativeAge('2026-07-15T12:00:00.000Z', now)).toBe('just now');
    expect(relativeAge('2026-07-15T12:05:00.000Z', now)).toBe('just now');
  });
});
