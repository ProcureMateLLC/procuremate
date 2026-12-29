import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { AccessibilityInfo, useColorScheme } from 'react-native';

import type { AppPreferences } from '../lib/preferences/store';
import { getPalette, type AppTheme, type AppColorScheme, radii, sizing, spacing } from './tokens';
import { scaleTypography, typography } from './typography';

const AppThemeContext = createContext<AppTheme | null>(null);

function useReducedMotionPreference(): boolean {
  const [reducedMotion, setReducedMotion] = useState(true);

  useEffect(() => {
    let isMounted = true;

    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (isMounted) {
        setReducedMotion(enabled);
      }
    });

    const subscription = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      setReducedMotion,
    );

    return () => {
      isMounted = false;
      subscription.remove();
    };
  }, []);

  return reducedMotion;
}

function useSystemTheme(preferences?: AppPreferences): AppTheme {
  const systemColorScheme = useColorScheme();
  const systemReducedMotion = useReducedMotionPreference();
  const systemScheme: AppColorScheme = systemColorScheme === 'dark' ? 'dark' : 'light';

  return useMemo(
    () => resolveAppTheme(systemScheme, systemReducedMotion, preferences),
    [preferences, systemReducedMotion, systemScheme],
  );
}

export function resolveAppTheme(
  systemScheme: AppColorScheme,
  systemReducedMotion: boolean,
  preferences?: AppPreferences,
): AppTheme {
  const colorScheme =
    preferences?.colorMode === 'system' ? systemScheme : (preferences?.colorMode ?? 'light');
  const reducedMotion = systemReducedMotion || preferences?.reduceMotion === true;
  const textScale =
    preferences?.textSize === 'extra_large' ? 1.3 : preferences?.textSize === 'large' ? 1.15 : 1;
  return {
    colorScheme,
    colors: getPalette(colorScheme),
    spacing,
    radii,
    sizing,
    typography: textScale === 1 ? typography : scaleTypography(textScale),
    reducedMotion,
  };
}

export function AppThemeProvider({
  children,
  preferences,
}: Readonly<{ children: ReactNode; preferences?: AppPreferences }>) {
  const theme = useSystemTheme(preferences);

  return createElement(AppThemeContext.Provider, { value: theme }, children);
}

export function useAppTheme(): AppTheme {
  const contextTheme = useContext(AppThemeContext);
  const systemTheme = useSystemTheme();

  return contextTheme ?? systemTheme;
}
