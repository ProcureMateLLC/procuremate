import type { MobileWatchedStores, MobileWatchReceipt } from '@procuremate/shared-types';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { getPalette } from '../../../theme/tokens';
import { WatchedStores } from '../watched-stores';

const ids = {
  supplyCo: '22222222-2222-4222-8222-222222222222',
  careSupply: '33333333-3333-4333-8333-333333333333',
  hidden: '44444444-4444-4444-8444-444444444444',
} as const;

const view: MobileWatchedStores = {
  stores: [
    {
      vendorId: ids.supplyCo,
      vendorName: 'SupplyCo',
      unitPrice: 1.17,
      packSize: 24,
      packTotal: 28.08,
      shipping: 0,
      watching: true,
      freshness: { label: 'Checked today', detail: null, failed: false },
    },
    {
      vendorId: ids.careSupply,
      vendorName: 'Care Supply',
      unitPrice: 10,
      packSize: 1,
      packTotal: 12.5,
      shipping: 2.5,
      watching: false,
      freshness: {
        label: 'Last attempt failed · price is 4 days old',
        detail: "The store's page didn't load, so the old price was kept.",
        failed: true,
      },
    },
  ],
  hiddenWatchedVendorIds: [ids.hidden],
  canWatch: true,
  scheduleLine: 'Watched stores are checked about once a week.',
  costLine: 'Each store check runs one AI web search, paid from your AI credit.',
};

async function renderStores(
  overrides: Partial<MobileWatchedStores> = {},
  onSave = jest.fn<Promise<MobileWatchReceipt>, [string[]]>(),
) {
  const output = await render(
    <WatchedStores view={{ ...view, ...overrides }} unit="box" onSave={onSave} />,
  );
  return { ...output, onSave };
}

// Headlined as the web's Where to buy and Compare stores show it: what one
// pack costs delivered, with the per-unit price and any delivery beneath.
it('lists each store with its delivered price and how fresh that price is', async () => {
  await renderStores();

  expect(screen.getByText('WHERE TO BUY')).toBeTruthy();
  expect(screen.getByText('SupplyCo')).toBeTruthy();
  expect(screen.getByText('$28.08 per pack of 24')).toBeTruthy();
  expect(screen.getByText('$1.17 per box')).toBeTruthy();
  expect(screen.getByText('Checked today')).toBeTruthy();
  expect(screen.getByText('Care Supply')).toBeTruthy();
  expect(screen.getByText('$12.50 each')).toBeTruthy();
  expect(screen.getByText('$10.00 per box + $2.50 delivery')).toBeTruthy();
});

it('shows a failed check in the warning tone with what went wrong', async () => {
  await renderStores();

  // A failed check never reads as fresh: it is a warning pill, as on the web,
  // with the reason.
  const failed = screen.getByLabelText('Last attempt failed · price is 4 days old');
  expect(StyleSheet.flatten(failed.props.style).backgroundColor).toBe(getPalette('light').lowSoft);
  expect(screen.getByText("The store's page didn't load, so the old price was kept.")).toBeTruthy();
  // A fresh price is a plain muted line, not a pill.
  expect(screen.queryByLabelText('Checked today')).toBeNull();
  expect(StyleSheet.flatten(screen.getByText('Checked today').props.style).color).toBe(
    getPalette('light').textMuted,
  );
});

it('keeps Save disabled until the watched set actually changes', async () => {
  await renderStores();

  const save = screen.getByRole('button', { name: 'Save watched stores' });
  expect(save).toBeDisabled();
  expect(screen.getByLabelText('Watch SupplyCo')).toHaveProp('value', true);
  expect(screen.getByLabelText('Watch Care Supply')).toHaveProp('value', false);

  await fireEvent(screen.getByLabelText('Watch Care Supply'), 'valueChange', true);
  expect(screen.getByRole('button', { name: 'Save watched stores' })).toBeEnabled();

  await fireEvent(screen.getByLabelText('Watch Care Supply'), 'valueChange', false);
  expect(screen.getByRole('button', { name: 'Save watched stores' })).toBeDisabled();
});

it('saves the whole set: the chosen stores plus the watched ones with no price shown', async () => {
  const onSave = jest
    .fn<Promise<MobileWatchReceipt>, [string[]]>()
    .mockResolvedValue({ watchedVendorIds: [ids.careSupply, ids.hidden] });
  await renderStores({}, onSave);

  await fireEvent(screen.getByLabelText('Watch SupplyCo'), 'valueChange', false);
  await fireEvent(screen.getByLabelText('Watch Care Supply'), 'valueChange', true);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save watched stores' }));
  });

  // Leaving the hidden id out would switch that watch off.
  expect(onSave).toHaveBeenCalledWith([ids.careSupply, ids.hidden]);
  expect(screen.getByText('Watched stores saved.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save watched stores' })).toBeDisabled();
});

it('shows what the server now watches, not what was asked for', async () => {
  const onSave = jest
    .fn<Promise<MobileWatchReceipt>, [string[]]>()
    .mockResolvedValue({ watchedVendorIds: [ids.supplyCo, ids.hidden] });
  await renderStores({}, onSave);

  await fireEvent(screen.getByLabelText('Watch Care Supply'), 'valueChange', true);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save watched stores' }));
  });

  expect(screen.getByLabelText('Watch Care Supply')).toHaveProp('value', false);
  expect(screen.getByLabelText('Watch SupplyCo')).toHaveProp('value', true);
});

it('keeps the choice after a failed save and retries the identical set', async () => {
  const onSave = jest
    .fn<Promise<MobileWatchReceipt>, [string[]]>()
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce({ watchedVendorIds: [ids.supplyCo, ids.careSupply, ids.hidden] });
  await renderStores({}, onSave);

  await fireEvent(screen.getByLabelText('Watch Care Supply'), 'valueChange', true);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save watched stores' }));
  });

  expect(screen.getByText("Couldn't save watched stores. Try again.")).toBeTruthy();
  expect(screen.getByLabelText('Watch Care Supply')).toHaveProp('value', true);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save watched stores' }));
  });

  expect(onSave).toHaveBeenCalledTimes(2);
  expect(onSave.mock.calls[1]).toEqual(onSave.mock.calls[0]);
  expect(screen.getByText('Watched stores saved.')).toBeTruthy();
  expect(screen.queryByText("Couldn't save watched stores. Try again.")).toBeNull();
});

it("shows the server's reason when it refuses the save", async () => {
  const onSave = jest.fn<Promise<MobileWatchReceipt>, [string[]]>().mockRejectedValue({
    kind: 'forbidden',
    status: 403,
    code: 'capability',
    message: 'Only owners and managers can choose which stores to watch',
  });
  await renderStores({}, onSave);

  await fireEvent(screen.getByLabelText('Watch Care Supply'), 'valueChange', true);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save watched stores' }));
  });

  expect(
    screen.getByText('Only owners and managers can choose which stores to watch'),
  ).toBeTruthy();
});

it('tells an owner or manager when checks run and what one costs', async () => {
  await renderStores();

  expect(screen.getByText('Watched stores are checked about once a week.')).toBeTruthy();
  expect(
    screen.getByText('Each store check runs one AI web search, paid from your AI credit.'),
  ).toBeTruthy();
});

it('shows a read-only list with a Watching pill to someone who cannot choose', async () => {
  await renderStores({ canWatch: false });

  expect(screen.queryByLabelText('Watch SupplyCo')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Save watched stores' })).toBeNull();
  expect(screen.getByLabelText('Watching')).toBeTruthy();
  // When checks run matters to anyone once something is watched; the credit
  // cost matters only to someone who can change the set.
  expect(screen.getByText('Watched stores are checked about once a week.')).toBeTruthy();
  expect(
    screen.queryByText('Each store check runs one AI web search, paid from your AI credit.'),
  ).toBeNull();
});

it('says nothing about the schedule to a read-only viewer when nothing is watched', async () => {
  await renderStores({
    canWatch: false,
    hiddenWatchedVendorIds: [],
    stores: view.stores.map((store) => ({ ...store, watching: false })),
  });

  expect(screen.queryByLabelText('Watching')).toBeNull();
  expect(screen.queryByText('Watched stores are checked about once a week.')).toBeNull();
});

it('says there are no store prices yet instead of showing an empty list', async () => {
  await renderStores({ stores: [] });

  expect(screen.getByText('No store prices yet.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save watched stores' })).toBeNull();
});
