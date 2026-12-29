import { resolveAppTheme } from '../use-app-theme';
import { DEFAULT_APP_PREFERENCES } from '../../lib/preferences/store';

it('starts light on a dark device, before and after default preferences load', () => {
  expect(resolveAppTheme('dark', false).colorScheme).toBe('light');
  expect(resolveAppTheme('dark', false, DEFAULT_APP_PREFERENCES).colorScheme).toBe('light');
});

it.each([
  ['system', 'dark'],
  ['light', 'light'],
  ['dark', 'dark'],
] as const)('applies %s color preference to a dark system', (colorMode, expected) => {
  expect(
    resolveAppTheme('dark', false, { colorMode, reduceMotion: false, textSize: 'default' })
      .colorScheme,
  ).toBe(expected);
});

it('honors system reduced motion and the account override, and applies text scale', () => {
  expect(
    resolveAppTheme('light', true, {
      colorMode: 'system',
      reduceMotion: false,
      textSize: 'default',
    }).reducedMotion,
  ).toBe(true);
  const overridden = resolveAppTheme('light', false, {
    colorMode: 'system',
    reduceMotion: true,
    textSize: 'extra_large',
  });
  expect(overridden.reducedMotion).toBe(true);
  expect(overridden.typography.body.fontSize).toBe(21);
});
