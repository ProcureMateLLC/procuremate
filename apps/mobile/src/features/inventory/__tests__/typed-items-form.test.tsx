import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { TypedItemsForm, TypedItemsUnmatchedError } from '../typed-items-form';

async function typeLine(name: string, quantity: string) {
  await fireEvent.changeText(screen.getByLabelText('Item 1 name'), name);
  await fireEvent.changeText(screen.getByLabelText('Item 1 quantity'), quantity);
}

async function pressSave() {
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save 1 item' }));
  });
}

// The form owns the replay key so that a save retried after a lost response
// settles on the server's ledger receipt instead of creating the items twice.
// Minting the key per attempt at the call site (the earlier shape) handed every
// retry a fresh key — a double count waiting for one flaky connection.
it('holds one replay key across a failed save and rotates it only after success', async () => {
  const submit = jest
    .fn<Promise<void>, [unknown, string]>()
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValue(undefined);

  await render(<TypedItemsForm submit={submit} />);
  await typeLine('Canned soup', '12');
  await pressSave();

  // The failed attempt keeps the rows and shows the retry copy.
  expect(screen.getByText('Could not save those items. Try again.')).toBeTruthy();
  expect(screen.getByLabelText('Item 1 name').props.value).toBe('Canned soup');

  await pressSave();

  expect(submit).toHaveBeenCalledTimes(2);
  const firstKey = submit.mock.calls[0]![1];
  const retryKey = submit.mock.calls[1]![1];
  expect(firstKey).toMatch(/^typed-items-/);
  expect(retryKey).toBe(firstKey);

  // Success spends the key: the next add is a different logical save.
  expect(screen.getByLabelText('Item 1 name').props.value).toBe('');
  await typeLine('Gloves', '3');
  await pressSave();

  expect(submit).toHaveBeenCalledTimes(3);
  expect(submit.mock.calls[2]![1]).not.toBe(firstKey);
  expect(submit.mock.calls[2]![0]).toEqual([{ display_name: 'Gloves', quantity: 3 }]);
});

// "Nothing matched" is not a transport failure: the server completed the
// request with a zero-effect receipt, so replaying the same key would return
// "0 saved" forever. The form keeps the rows, names the problem, and mints a
// fresh key for the corrected attempt.
it('keeps the rows, explains an unmatched save, and rotates the key for the retry', async () => {
  const submit = jest
    .fn<Promise<void>, [unknown, string]>()
    .mockRejectedValueOnce(new TypedItemsUnmatchedError(['Canned soup']))
    .mockResolvedValue(undefined);

  await render(<TypedItemsForm submit={submit} />);
  await typeLine('Canned soup', '12');
  await pressSave();

  expect(
    screen.getByText(
      "Canned soup didn't match a product. Try the name as it appears on the shelf.",
    ),
  ).toBeTruthy();
  expect(screen.getByLabelText('Item 1 name').props.value).toBe('Canned soup');

  await fireEvent.changeText(screen.getByLabelText('Item 1 name'), 'Soup, canned');
  await pressSave();

  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]![1]).not.toBe(submit.mock.calls[0]![1]);
  expect(submit.mock.calls[1]![0]).toEqual([{ display_name: 'Soup, canned', quantity: 12 }]);
});
