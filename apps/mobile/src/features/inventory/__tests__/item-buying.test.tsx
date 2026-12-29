import type {
  MobileItemBuying,
  MobileReorderBy,
  MobileWatchReceipt,
} from '@procuremate/shared-types';
import { fireEvent, render, screen } from '@testing-library/react-native';

import { ItemBuying } from '../item-buying';

const dated: MobileReorderBy = {
  headline: 'Order in 5 days',
  summary: 'About 12 days left. Delivery takes about 5 days.',
  detail:
    'At this pace, your stock lasts about 12 days. Allow 5 days for delivery and 2 extra days as a buffer.',
  rows: [
    { label: 'Typical usage', value: '14 boxes/week' },
    { label: 'Usage window', value: 'Last 60 days · 18 recorded uses' },
    { label: 'Delivery estimate', value: '5 days · assumed' },
  ],
  footnote:
    "This is an estimate. We'll update it when your counts, usage or delivery information changes.",
  nextAction: null,
};

const undated: MobileReorderBy = {
  headline: 'Not enough usage history yet',
  summary: null,
  detail: 'A reorder date will appear when there is enough reliable information.',
  rows: [{ label: 'Usage window', value: 'Last 60 days · 1 recorded use' }],
  footnote: null,
  nextAction: { kind: 'set_target', label: 'Set a target' },
};

const buying: MobileItemBuying = {
  price: {
    current: 1.17,
    priceDateLabel: 'Price from 3 days ago',
    vsUsualLabel: '12.5% below usual',
    sampleSize: 12,
  },
  timing: {
    headline: 'A good time to buy',
    detail: 'The price is below what you usually pay.',
  },
  reorderBy: dated,
  stores: {
    stores: [],
    hiddenWatchedVendorIds: [],
    canWatch: false,
    scheduleLine: 'Watched stores are checked about once a week.',
    costLine: 'Each store check runs one AI web search, paid from your AI credit.',
  },
};

async function renderBuying(
  overrides: Partial<MobileItemBuying> = {},
  props: Partial<{
    onAskArgus: (() => void) | null;
    onSetTarget: (() => void) | null;
  }> = {},
) {
  const onComparePress = jest.fn();
  const onSaveWatched = jest.fn<Promise<MobileWatchReceipt>, [string[]]>();
  const output = await render(
    <ItemBuying
      buying={{ ...buying, ...overrides }}
      onAskArgus={props.onAskArgus ?? null}
      onComparePress={onComparePress}
      onSaveWatched={onSaveWatched}
      onSetTarget={props.onSetTarget ?? null}
      unit="box"
    />,
  );
  return { ...output, onComparePress };
}

it('summarizes the latest price with its date, how it compares, and what it rests on', async () => {
  await renderBuying();

  expect(screen.getByText('PRICE')).toBeTruthy();
  expect(screen.getByText('Latest price $1.17 per box')).toBeTruthy();
  expect(screen.getByText('Price from 3 days ago')).toBeTruthy();
  expect(screen.getByText('12.5% below usual')).toBeTruthy();
  expect(screen.getByText('Based on 12 recorded prices')).toBeTruthy();
  // Never "checked": this summary does not know how the store's last check went.
  expect(screen.queryByText(/checked/i)).toBeNull();
});

it('renders exact shared spend and count qualifications without calculating or hiding their scope', async () => {
  await renderBuying({
    timing: null,
    reorderBy: {
      ...undated,
      headline: 'Verify the count before planning',
      nextAction: null,
      rows: [
        { label: 'On hand in this building', value: 'Not verified — check the count' },
        { label: 'Verified purchase spend', value: 'USD 1,000.00' },
        { label: 'Purchase period', value: '2026-10-01 to 2026-11-01 (end excluded; UTC)' },
        { label: 'Purchase coverage', value: 'Recorded facts only; source coverage unknown.' },
      ],
    },
  });
  expect(screen.getByText('Verify the count before planning')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Why no date yet?' }));
  expect(screen.getByText('USD 1,000.00')).toBeTruthy();
  expect(screen.getByText('Not verified — check the count')).toBeTruthy();
  expect(screen.getByText('2026-10-01 to 2026-11-01 (end excluded; UTC)')).toBeTruthy();
  expect(screen.queryByText('A good time to buy')).toBeNull();
});

it('shows the buy-timing advice the server worded', async () => {
  await renderBuying();

  expect(screen.getByText('A good time to buy')).toBeTruthy();
  expect(screen.getByText('The price is below what you usually pay.')).toBeTruthy();
});

it('says there is not enough price history instead of inventing a price', async () => {
  await renderBuying({ price: null, timing: null });

  expect(screen.getByText('Not enough price history yet.')).toBeTruthy();
  expect(screen.queryByText(/Latest price/)).toBeNull();
  expect(screen.queryByText('A good time to buy')).toBeNull();
});

it('leaves out a price date or a comparison the server could not back', async () => {
  await renderBuying({
    price: { current: 1.17, priceDateLabel: null, vsUsualLabel: null, sampleSize: 2 },
    timing: null,
  });

  expect(screen.getByText('Latest price $1.17 per box')).toBeTruthy();
  expect(screen.queryByText(/Price from/)).toBeNull();
  expect(screen.queryByText(/usual/)).toBeNull();
  expect(screen.getByText('Based on 2 recorded prices')).toBeTruthy();
});

it('shows the reorder date and opens the evidence behind it on demand', async () => {
  await renderBuying();

  expect(screen.getByText('REORDER DATE')).toBeTruthy();
  expect(screen.getByText('Order in 5 days')).toBeTruthy();
  expect(screen.getByText('About 12 days left. Delivery takes about 5 days.')).toBeTruthy();
  expect(screen.queryByText('Typical usage')).toBeNull();

  const why = screen.getByRole('button', { name: 'Why this date?' });
  expect(why).not.toBeExpanded();
  await fireEvent.press(why);

  expect(screen.getByRole('button', { name: 'Why this date?' })).toBeExpanded();
  expect(screen.getByText(dated.detail)).toBeTruthy();
  expect(screen.getByText('Typical usage')).toBeTruthy();
  expect(screen.getByText('14 boxes/week')).toBeTruthy();
  expect(screen.getByText('Last 60 days · 18 recorded uses')).toBeTruthy();
  expect(screen.getByText('5 days · assumed')).toBeTruthy();
  expect(screen.getByText(dated.footnote ?? '')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Why this date?' }));
  expect(screen.queryByText('Typical usage')).toBeNull();
});

it('explains a missing date without inventing one', async () => {
  await renderBuying({ reorderBy: undated });

  expect(screen.getByText('Not enough usage history yet')).toBeTruthy();
  expect(screen.getByText(undated.detail)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Why this date?' })).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: 'Why no date yet?' }));
  expect(screen.getByText('Last 60 days · 1 recorded use')).toBeTruthy();
});

it('opens the stock-limit form when the next step is to set a target', async () => {
  const onSetTarget = jest.fn();
  await renderBuying({ reorderBy: undated }, { onSetTarget });

  await fireEvent.press(screen.getByRole('button', { name: 'Set a target' }));

  expect(onSetTarget).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Ask an owner or manager to set a target.')).toBeNull();
});

it('points someone who cannot set a target to who can', async () => {
  await renderBuying({ reorderBy: undated }, { onSetTarget: null });

  expect(screen.queryByRole('button', { name: 'Set a target' })).toBeNull();
  expect(screen.getByText('Ask an owner or manager to set a target.')).toBeTruthy();
});

it('opens Compare stores when the next step is to check prices, with one button for it', async () => {
  const { onComparePress } = await renderBuying({
    reorderBy: { ...undated, nextAction: { kind: 'check_prices', label: 'Check prices' } },
  });

  await fireEvent.press(screen.getByRole('button', { name: 'Check prices' }));

  expect(onComparePress).toHaveBeenCalledTimes(1);
  // The card's own action already opens Compare stores; a second button for
  // the same screen would be two ways to do one thing.
  expect(screen.queryByRole('button', { name: 'Compare stores' })).toBeNull();
});

it('offers Compare stores', async () => {
  const { onComparePress } = await renderBuying();

  await fireEvent.press(screen.getByRole('button', { name: 'Compare stores' }));

  expect(onComparePress).toHaveBeenCalledTimes(1);
});

it('shows no reorder card when an internal move answers the shortage', async () => {
  const { onComparePress } = await renderBuying({ reorderBy: null });

  expect(screen.queryByText('REORDER DATE')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Compare stores' }));
  expect(onComparePress).toHaveBeenCalledTimes(1);
});

it('lists where to buy', async () => {
  await renderBuying();

  expect(screen.getByText('WHERE TO BUY')).toBeTruthy();
  expect(screen.getByText('No store prices yet.')).toBeTruthy();
});

it('offers Ask Argus only when the screen passes it', async () => {
  const onAskArgus = jest.fn();
  await renderBuying({}, { onAskArgus });

  await fireEvent.press(screen.getByRole('button', { name: 'Ask Argus about this' }));
  expect(onAskArgus).toHaveBeenCalledTimes(1);
});

it('hides Ask Argus when the screen does not allow it', async () => {
  await renderBuying({}, { onAskArgus: null });

  expect(screen.queryByRole('button', { name: 'Ask Argus about this' })).toBeNull();
});
