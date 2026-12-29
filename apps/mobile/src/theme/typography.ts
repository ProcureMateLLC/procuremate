const fontFamilies = {
  body: 'DMSans',
  display: 'Manrope',
} as const;

export const typography = {
  caption: {
    fontFamily: fontFamilies.body,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '600',
  },
  body: {
    fontFamily: fontFamilies.body,
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '400',
  },
  bodyStrong: {
    fontFamily: fontFamilies.body,
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '700',
  },
  title: {
    fontFamily: fontFamilies.display,
    fontSize: 24,
    lineHeight: 30,
    fontWeight: '700',
  },
  display: {
    fontFamily: fontFamilies.display,
    fontSize: 32,
    lineHeight: 40,
    fontWeight: '800',
  },
} as const;

export type Typography = typeof typography;

export function scaleTypography(scale: number): Typography {
  return Object.fromEntries(
    Object.entries(typography).map(([key, style]) => [
      key,
      {
        ...style,
        fontSize: Math.round(style.fontSize * scale),
        lineHeight: Math.round(style.lineHeight * scale),
      },
    ]),
  ) as unknown as Typography;
}
