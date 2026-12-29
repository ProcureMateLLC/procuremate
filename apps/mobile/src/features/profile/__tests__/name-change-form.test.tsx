import { fireEvent, render, screen } from '@testing-library/react-native';
import { NameChangeForm } from '../name-change-form';

it('submits only a changed nonempty trimmed name and shows the saved result', async () => {
  const save = jest.fn().mockResolvedValue('Alex Stone');
  await render(<NameChangeForm currentName="Alex" save={save} />);
  expect(screen.getByRole('button', { name: 'Save name' })).toBeDisabled();
  await fireEvent.changeText(screen.getByLabelText('Display name'), '   ');
  expect(screen.getByRole('button', { name: 'Save name' })).toBeDisabled();
  await fireEvent.changeText(screen.getByLabelText('Display name'), '  Alex Stone  ');
  await fireEvent.press(screen.getByRole('button', { name: 'Save name' }));
  expect(save).toHaveBeenCalledWith('Alex Stone');
  expect(screen.getByText('Name saved.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save name' })).toBeDisabled();
});
it('keeps an unsaved name editable after an error for a real retry', async () => {
  const save = jest
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce('New name');
  await render(<NameChangeForm currentName="Alex" save={save} />);
  await fireEvent.changeText(screen.getByLabelText('Display name'), 'New name');
  await fireEvent.press(screen.getByRole('button', { name: 'Save name' }));
  expect(screen.getByLabelText('Display name').props.value).toBe('New name');
  expect(screen.queryByText('Name saved.')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Save name' }));
  expect(save).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Name saved.')).toBeTruthy();
});
