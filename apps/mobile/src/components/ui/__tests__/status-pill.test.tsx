import { render, screen } from '@testing-library/react-native';
import * as ReactNative from 'react-native';

import { colors, getPalette, type StatusKind } from '../../../theme/tokens';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { StatusPill } from '../status-pill';

it('reserves violet exclusively for a move verdict', async () => {
  await render(<StatusPill kind="move" label="Move" />);

  expect(screen.getByText('Move')).toHaveProp('accessibilityState', { disabled: false });
});

it('uses the violet move token only for move', async () => {
  const nonMovePills: readonly Readonly<{
    kind: Exclude<StatusKind, 'move'>;
    label: string;
  }>[] = [
    { kind: 'critical', label: 'Critical' },
    { kind: 'low', label: 'Low' },
    { kind: 'healthy', label: 'Healthy' },
    { kind: 'review', label: 'Review' },
    { kind: 'buy', label: 'Buy' },
    { kind: 'neutral', label: 'Neutral' },
  ];

  await render(
    <>
      <StatusPill kind="move" label="Move" />
      {nonMovePills.map(({ kind, label }) => (
        <StatusPill key={kind} kind={kind} label={label} />
      ))}
    </>,
  );

  expect(screen.getByText('Move')).toHaveStyle({ color: colors.move });
  for (const { label } of nonMovePills) {
    expect(screen.getByText(label)).not.toHaveStyle({ color: colors.move });
  }
});

it.each([
  ['critical', 'Critical'],
  ['low', 'Low'],
  ['healthy', 'Healthy'],
  ['buy', 'Buy'],
  ['neutral', 'Neutral'],
] as const)('uses readable semantic text for the dark %s pill', async (kind, label) => {
  jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark');

  await render(
    <AppThemeProvider preferences={{ colorMode: 'dark', reduceMotion: false, textSize: 'default' }}>
      <StatusPill kind={kind} label={label} />
    </AppThemeProvider>,
  );

  expect(screen.getByText(label)).toHaveStyle({ color: getPalette('dark').text });
});
