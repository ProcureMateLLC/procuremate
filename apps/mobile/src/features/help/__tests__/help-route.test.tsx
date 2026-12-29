import { render } from '@testing-library/react-native';
import { Linking } from 'react-native';

import HelpRoute from '../../../../app/help';

const mockBack = jest.fn();
const mockCanDismiss = jest.fn(() => false);
const mockReplace = jest.fn();
const mockOpenBrowser = jest.fn().mockResolvedValue({ type: 'dismiss' });
let mockHelpProps: Record<string, unknown> | null = null;
let mockExpoConfig: Record<string, unknown> | null = {
  version: '1.4.0',
  ios: { buildNumber: '27' },
  android: { versionCode: 27 },
};

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    get expoConfig() {
      return mockExpoConfig;
    },
  },
}));
jest.mock('expo-router', () => ({
  useRouter: () => ({ back: mockBack, canDismiss: mockCanDismiss, replace: mockReplace }),
}));
jest.mock('expo-web-browser', () => ({
  openBrowserAsync: (url: string) => mockOpenBrowser(url),
}));
jest.mock('../help-screen', () => ({
  HelpScreen: (props: Record<string, unknown>) => {
    mockHelpProps = props;
    return null;
  },
}));

const openUrl = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);

beforeEach(() => {
  jest.clearAllMocks();
  mockCanDismiss.mockReturnValue(false);
  mockHelpProps = null;
  mockExpoConfig = { version: '1.4.0', ios: { buildNumber: '27' }, android: { versionCode: 27 } };
});

it('wires the version from the Expo config, the two mail actions, the policy page and back', async () => {
  await render(<HelpRoute />);

  expect(mockHelpProps).toMatchObject({ versionLabel: 'App version 1.4.0 (build 27)' });
  const props = mockHelpProps as {
    onBack: () => void;
    onEmailSupport: () => Promise<void>;
    onOpenPrivacyPolicy: () => Promise<void>;
    onReportProblem: () => Promise<void>;
  };
  await props.onEmailSupport();
  await props.onReportProblem();
  await props.onOpenPrivacyPolicy();
  expect(openUrl.mock.calls).toEqual([
    ['mailto:support@procuremateai.com'],
    ['mailto:support@procuremateai.com?subject=Bug%20report'],
  ]);
  expect(mockOpenBrowser).toHaveBeenCalledWith('https://www.procuremateai.com/privacy');
  props.onBack();
  expect(mockBack).not.toHaveBeenCalled();
  expect(mockReplace).toHaveBeenCalledWith('/more');
});

it('still opens with an unknown version when the Expo config is absent', async () => {
  mockExpoConfig = null;
  await render(<HelpRoute />);
  expect(mockHelpProps).toMatchObject({ versionLabel: 'App version unknown (build unknown)' });
});

it('surfaces a failed mail open to the screen rather than swallowing it', async () => {
  openUrl.mockRejectedValueOnce(new Error('No mail account is set up'));
  await render(<HelpRoute />);
  await expect(
    (mockHelpProps as { onEmailSupport: () => Promise<void> }).onEmailSupport(),
  ).rejects.toThrow('No mail account is set up');
});
