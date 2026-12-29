import { getPalette } from '../tokens';

it('provides a semantic readable foreground for critical surfaces', () => {
  expect(getPalette('light').onCritical).toBe('#FFFFFF');
  expect(getPalette('dark').onCritical).toBe('#FFFFFF');
});

it.each(['light', 'dark'] as const)('keeps text on brand navy readable in %s mode', (scheme) => {
  const palette = getPalette(scheme);

  expect(contrastRatio(palette.onNavy, palette.navy)).toBeGreaterThanOrEqual(4.5);
});

it('keeps dark semantic status surfaces readable', () => {
  const palette = getPalette('dark');

  for (const background of [
    palette.criticalSoft,
    palette.lowSoft,
    palette.healthySoft,
    palette.buySoft,
    palette.neutralSoft,
  ]) {
    expect(contrastRatio(palette.text, background)).toBeGreaterThanOrEqual(4.5);
  }
});

it('keeps dark validation captions readable on app surfaces', () => {
  const palette = getPalette('dark');

  expect(contrastRatio(palette.criticalText, palette.surface)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(palette.lowText, palette.surface)).toBeGreaterThanOrEqual(4.5);
});

it.each(['light', 'dark'] as const)(
  'keeps the Move pill violet readable in %s mode',
  (colorScheme) => {
    const palette = getPalette(colorScheme);

    expect(contrastRatio(palette.move, palette.aquaSoft)).toBeGreaterThanOrEqual(4.5);
  },
);

it.each(['light', 'dark'] as const)('keeps text on Move actions readable in %s mode', (scheme) => {
  const palette = getPalette(scheme);

  expect(contrastRatio(palette.onMove, palette.move)).toBeGreaterThanOrEqual(4.5);
});

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = hex
      .slice(1)
      .match(/.{2}/g)
      ?.map((part) => Number.parseInt(part, 16) / 255);
    if (channels === undefined || channels.length !== 3) throw new Error(`Invalid color: ${hex}`);
    const normalizedChannels = channels.map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
    const [red, green, blue] = normalizedChannels;
    if (red === undefined || green === undefined || blue === undefined) {
      throw new Error(`Invalid color: ${hex}`);
    }
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  if (lighter === undefined || darker === undefined) throw new Error('Expected two colors');
  return (lighter + 0.05) / (darker + 0.05);
}
