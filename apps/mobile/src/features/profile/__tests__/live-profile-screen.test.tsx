import { fireEvent, render, screen } from '@testing-library/react-native';
import type { ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { LiveProfileScreen } from '../live-profile-screen';
import { updateProfileName } from '../../../lib/api/profile';

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: null, error: null, refetch: jest.fn() }),
}));
jest.mock('../../../lib/api/ai-usage', () => ({ loadAiUsage: jest.fn() }));
jest.mock('../../../lib/api/profile', () => ({ updateProfileName: jest.fn() }));
jest.mock('../../../lib/auth/client', () => ({ updateEmail: jest.fn() }));
const bootstrap = {
  user: { id: 'self', email: 'alex@example.test', displayName: 'Alex' },
  organization: { id: 'org', name: 'Harbor', vertical: 'other' },
  role: 'staff',
} as ReadyMobileBootstrap;

it('refreshes bootstrap only after the canonical name endpoint confirms its save', async () => {
  const refresh = jest.fn();
  jest.mocked(updateProfileName).mockResolvedValue({ name: 'Alex Stone' });
  await render(
    <LiveProfileScreen
      bootstrap={bootstrap}
      allowProfileChanges
      onProfileSaved={refresh}
      onBack={jest.fn()}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('Display name'), 'Alex Stone');
  await fireEvent.press(screen.getByRole('button', { name: 'Save name' }));
  expect(updateProfileName).toHaveBeenCalledWith('Alex Stone');
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Name saved.')).toBeTruthy();
});

it('does not expose write controls for an offline profile', async () => {
  await render(<LiveProfileScreen bootstrap={bootstrap} onBack={jest.fn()} />);
  expect(screen.queryByRole('button', { name: 'Save name' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Change email' })).toBeNull();
});
