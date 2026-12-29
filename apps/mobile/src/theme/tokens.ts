import type { Typography } from './typography';

export const colors = {
  navy: '#00143F',
  aqua: '#6FF1F4',
  green: '#044744',
  aquaSoft: '#E9FCFD',
  canvas: '#FFFFFF',
  surface: '#FFFFFF',
  surfaceMuted: '#F2F5F8',
  move: '#7157D9',
} as const;

export type StatusKind = 'critical' | 'low' | 'healthy' | 'review' | 'buy' | 'move' | 'neutral';

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export const radii = {
  sm: 8,
  md: 12,
  lg: 18,
  pill: 999,
} as const;

export const sizing = {
  minimumTouchTarget: 44,
} as const;

const lightPalette = {
  ...colors,
  text: colors.navy,
  textMuted: '#52627D',
  border: '#D8E0E8',
  critical: '#B42318',
  criticalText: '#B42318',
  onCritical: '#FFFFFF',
  onMove: '#FFFFFF',
  onNavy: '#FFFFFF',
  criticalSoft: '#FEE4E2',
  low: '#B54708',
  lowText: '#B54708',
  lowSoft: '#FEF0C7',
  healthy: '#067647',
  healthySoft: '#D1FADF',
  review: '#0E7490',
  reviewSoft: '#CFFAFE',
  buy: '#9A3412',
  buySoft: '#FFEDD5',
  neutral: '#52627D',
  neutralSoft: '#E7ECF2',
} as const;

const darkPalette = {
  ...lightPalette,
  canvas: '#071A3D',
  surface: '#102650',
  surfaceMuted: '#19345E',
  text: '#F7FBFF',
  textMuted: '#C5D1E2',
  criticalText: '#F7FBFF',
  border: '#36527C',
  aquaSoft: '#153D52',
  criticalSoft: '#552228',
  lowSoft: '#553A17',
  lowText: '#F7FBFF',
  healthySoft: '#123F32',
  reviewSoft: '#123E50',
  buySoft: '#51301D',
  move: '#BFB2FF',
  onMove: colors.navy,
  neutralSoft: '#263D60',
} as const;

export type AppColorScheme = 'light' | 'dark';

export type ThemeColors = Readonly<{
  [Key in keyof typeof lightPalette]: string;
}>;

export type AppTheme = Readonly<{
  colorScheme: AppColorScheme;
  colors: ThemeColors;
  spacing: typeof spacing;
  radii: typeof radii;
  sizing: typeof sizing;
  typography: Typography;
  reducedMotion: boolean;
}>;

export function getPalette(colorScheme: AppColorScheme): ThemeColors {
  return colorScheme === 'dark' ? darkPalette : lightPalette;
}
