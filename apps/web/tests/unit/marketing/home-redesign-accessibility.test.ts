import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  join(__dirname, '..', '..', '..', 'components', 'home-redesign', 'redesign.css'),
  'utf8',
);

interface Rgb {
  red: number;
  green: number;
  blue: number;
}

function colorToken(name: string): Rgb {
  const value = css.match(new RegExp(`${name}:\\s*#([0-9a-f]{6})`, 'i'))?.[1];
  expect(value, `${name} must remain a six-digit color token`).toBeDefined();
  return {
    red: Number.parseInt(value?.slice(0, 2) ?? '0', 16),
    green: Number.parseInt(value?.slice(2, 4) ?? '0', 16),
    blue: Number.parseInt(value?.slice(4, 6) ?? '0', 16),
  };
}

function luminance({ red, green, blue }: Rgb): number {
  const channels = [red, green, blue].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrast(foreground: Rgb, background: Rgb): number {
  const foregroundLuminance = luminance(foreground);
  const backgroundLuminance = luminance(background);
  return (
    (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
    (Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
  );
}

function ruleBlock(selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const block = css.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`))?.[1];
  expect(block, `${selector} must have a CSS rule`).toBeDefined();
  return block ?? '';
}

function cssDeclaration(selector: string, property: string): string {
  const value = ruleBlock(selector)
    .match(new RegExp(`${property}:\\s*([^;]+);`))?.[1]
    ?.trim();
  expect(value, `${selector} needs an explicit ${property}`).toBeDefined();
  return value ?? '';
}

function cssPixels(selector: string, property: string): number {
  const value = cssDeclaration(selector, property).match(/^(\d+)px$/)?.[1];
  expect(value, `${selector} ${property} must use whole CSS pixels`).toBeDefined();
  return Number(value ?? 0);
}

function translucentBackground(selector: string): { color: Rgb; alpha: number } {
  const value = ruleBlock(selector).match(
    /background:\s*rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)/,
  );
  expect(value, `${selector} needs an rgba background`).toBeDefined();
  return {
    color: {
      red: Number(value?.[1] ?? 0),
      green: Number(value?.[2] ?? 0),
      blue: Number(value?.[3] ?? 0),
    },
    alpha: Number(value?.[4] ?? 0),
  };
}

function composite(foreground: Rgb, alpha: number, background: Rgb): Rgb {
  return {
    red: Math.round(foreground.red * alpha + background.red * (1 - alpha)),
    green: Math.round(foreground.green * alpha + background.green * (1 - alpha)),
    blue: Math.round(foreground.blue * alpha + background.blue * (1 - alpha)),
  };
}

describe('home redesign accessibility tokens', () => {
  const lightSurfaces = ['--paper', '--paper-2'].map(colorToken);
  lightSurfaces.push({ red: 255, green: 255, blue: 255 });

  it('keeps tertiary marketing text at WCAG AA contrast on every light surface', () => {
    const tertiaryText = colorToken('--ink-3');

    for (const surface of lightSurfaces) {
      expect(contrast(tertiaryText, surface)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the large aqua display accent above the WCAG AA large-text threshold', () => {
    const accentText = colorToken('--aqua-deep');

    for (const surface of lightSurfaces) {
      expect(contrast(accentText, surface)).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps small aqua savings badges at normal-text AA contrast on their real tint', () => {
    const accentText = colorToken('--aqua-deep');
    const paper = colorToken('--paper');

    for (const { selector, surface } of [
      {
        selector: '.theme-redesign .argus-deal-save',
        surface: '.theme-redesign .argus-deal',
      },
      {
        selector: '.theme-redesign .inv-result-save',
        surface: '.theme-redesign .inv-result',
      },
    ]) {
      const { color, alpha } = translucentBackground(selector);
      expect(cssDeclaration(selector, 'color')).toBe('var(--aqua-deep)');
      expect(cssDeclaration(surface, 'background')).toBe('var(--paper)');
      const renderedBackground = composite(color, alpha, paper);

      expect(cssPixels(selector, 'font-size')).toBeLessThan(18);
      expect(contrast(accentText, renderedBackground)).toBeGreaterThanOrEqual(4.5);
    }

    const addedResult = '.theme-redesign .inv-result.added .inv-result-save';
    expect(cssDeclaration(addedResult, 'background')).toBe('var(--paper-2)');
    expect(cssDeclaration(addedResult, 'color')).toBe('var(--ink-3)');
  });

  it('keeps the mobile navigation toggle at least 44 by 44 CSS pixels', () => {
    const selector = '.theme-redesign .nav-toggle';
    expect(cssPixels(selector, 'width')).toBeGreaterThanOrEqual(44);
    expect(cssPixels(selector, 'height')).toBeGreaterThanOrEqual(44);
  });

  it('starts the mobile drawer below the taller navigation header at each breakpoint', () => {
    const drawerInsets = [
      ...css.matchAll(/\.theme-redesign \.nav-mobile\s*\{[^}]*inset:\s*(\d+)px 0 0 0;/g),
    ].map((match) => Number(match[1]));

    expect(drawerInsets).toEqual([80, 68]);
  });

  it('keeps trial details below the centered homepage actions', () => {
    expect(cssDeclaration('.theme-redesign .hero-cta', 'display')).toBe('flex');
    expect(cssDeclaration('.theme-redesign .hero-cta', 'justify-content')).toBe('center');
    expect(cssPixels('.theme-redesign .hero-desktop-note', 'min-height')).toBeGreaterThanOrEqual(
      44,
    );
  });

  it('centers platform icons and aligns download actions in equal-height cards', () => {
    expect(cssDeclaration('.theme-redesign .dl-card', 'display')).toBe('flex');
    expect(cssDeclaration('.theme-redesign .dl-card', 'flex-direction')).toBe('column');
    expect(cssDeclaration('.theme-redesign .dl-card', 'align-items')).toBe('center');
    expect(cssDeclaration('.theme-redesign .dl-card-glyph', 'margin')).toBe('0 auto 20px');
    expect(cssDeclaration('.theme-redesign .dl-card-actions', 'margin-top')).toBe('auto');
  });
});
