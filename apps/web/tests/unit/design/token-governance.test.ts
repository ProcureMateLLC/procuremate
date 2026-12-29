import { describe, it, expect } from 'vitest';
import {
  STYLESHEETS,
  contrast,
  findCycle,
  referenceGraph,
  withoutTokenDefinitions,
} from './css-source';

/**
 * The governing layer, made enforceable.
 *
 * PM-419: depth and motion were not missing, they were UNGOVERNED — 118 shadows
 * over 4 tokens, and 85 transitions over no motion tokens at all, spelled 61
 * different ways. Adding tokens fixes that once; this keeps it fixed, because
 * the failure mode is not "nobody added tokens", it is "the next component adds
 * one more hand-written value and nobody notices".
 *
 * These read the stylesheets as text on purpose. jsdom does not resolve custom
 * properties across files, and the thing under test is the SOURCE convention.
 */
const { design, extras } = STYLESHEETS;

/** Declarations, with the `:root` token definitions themselves excluded. */
function declarationsOutsideRoot(css: string, property: string): string[] {
  // Token definitions live in `:root` / `[data-theme='dark']` blocks and are the
  // one place a raw value is correct — that is what a token IS.
  const withoutTokenBlocks = withoutTokenDefinitions(css);
  const re = new RegExp(`${property}:([^;{}]*);`, 'g');
  return [...withoutTokenBlocks.matchAll(re)].map((m) => m[1] ?? '');
}

describe('motion is governed by tokens', () => {
  it.each([
    ['design.css', design],
    ['design-extras.css', extras],
  ])('%s has no hand-written transition duration', (_name, css) => {
    const offenders = declarationsOutsideRoot(css, 'transition').filter((body) =>
      /(?<![\w.-])[\d.]+m?s(?![\w-])/.test(body),
    );
    expect(offenders).toEqual([]);
  });

  it.each([
    ['design.css', design],
    ['design-extras.css', extras],
  ])('%s has no hand-written easing curve', (_name, css) => {
    // `ease` and friends resolve to the same curve --pm-ease-standard names, but
    // a raw cubic-bezier is a new curve nobody agreed to. The token definitions
    // are the one place a raw curve belongs: banning it there too is what pushed
    // #579 to define the ease tokens as themselves.
    const outsideTokens = withoutTokenDefinitions(css);
    expect(outsideTokens.match(/cubic-bezier\(/g) ?? []).toEqual([]);
  });

  it('defines every easing token as a real curve', () => {
    for (const token of ['--pm-ease-standard', '--pm-ease-emphasized', '--pm-ease-exit']) {
      const value = design.match(new RegExp(`${token}:\\s*([^;]*);`))?.[1]?.trim() ?? '';
      expect(value, `${token} is not defined`).not.toBe('');
      expect(value, `${token} must be a curve, not another variable`).not.toMatch(/var\(/);
    }
  });

  it('zeroes the duration tokens under prefers-reduced-motion', () => {
    // This one block is what replaced fourteen hand-maintained selector
    // allowlists, and it is the only reduced-motion handling design-extras.css
    // has ever had. If it goes, motion silently comes back for everyone.
    const block = design.match(/@media \(prefers-reduced-motion: reduce\) \{\s*:root \{([^}]*)\}/);
    expect(block, 'the :root reduced-motion block is missing').not.toBeNull();
    expect(block?.[1]).toContain('--pm-dur-fast');
    expect(block?.[1]).toContain('--pm-dur-base');
  });
});

describe('text and focus colors are readable (light theme)', () => {
  /** The first definition of each hex token, which is the light `:root` block. */
  const lightHex = new Map<string, string>();
  for (const m of design.matchAll(/^\s*(--[\w-]+):\s*(#[0-9a-fA-F]{6})\b/gm)) {
    const name = m[1] ?? '';
    if (!lightHex.has(name)) lightHex.set(name, m[2] ?? '');
  }
  function hex(token: string): string {
    const value = lightHex.get(token);
    expect(value, `${token} has no light hex value`).toBeDefined();
    return value ?? '#000000';
  }

  it.each(['--pm-ink', '--pm-ink-2', '--pm-ink-3'])(
    '%s clears 4.5:1 on white and on the grey surface',
    (token) => {
      expect(contrast(hex(token), '#ffffff')).toBeGreaterThanOrEqual(4.5);
      expect(contrast(hex(token), hex('--pm-surface'))).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(['pos', 'warn', 'err', 'violet'])('the %s pill text clears 4.5:1 on its tint', (tone) => {
    expect(contrast(hex(`--pm-${tone}`), hex(`--pm-${tone}-bg`))).toBeGreaterThanOrEqual(4.5);
  });

  it('draws the focus ring in a color that stands out from white (3:1)', () => {
    const ring = design.match(/--pm-ring-focus:[^;]*var\((--pm-[\w-]+)\)\s*;/)?.[1] ?? '';
    expect(contrast(hex(ring), '#ffffff')).toBeGreaterThanOrEqual(3);
  });
});

describe('custom properties resolve', () => {
  /**
   * A custom property that refers to itself, directly or through other
   * properties, is invalid at computed-value time. Every declaration that uses
   * it then falls back silently: from #579 until it was caught, both ease tokens
   * pointed at themselves and every sheet, drawer and modal entrance ran in 0s.
   */
  it('finds a self-reference when there is one', () => {
    expect(findCycle(referenceGraph(':root { --a: var(--a); }'))).toEqual(['--a', '--a']);
    expect(findCycle(referenceGraph(':root { --a: var(--b); --b: var(--a, red); }'))).toEqual([
      '--a',
      '--b',
      '--a',
    ]);
    expect(findCycle(referenceGraph(':root { --a: var(--b); --b: 1px; }'))).toBeNull();
  });

  it.each([
    ['design.css', design],
    ['design-extras.css', extras],
  ])('%s has no custom property that refers to itself', (_name, css) => {
    expect(findCycle(referenceGraph(css))).toBeNull();
  });
});

describe('elevation is governed by tokens', () => {
  it('defines the four heights plus the drawer and glass steps', () => {
    for (const token of [
      '--pm-lift-resting',
      '--pm-lift-raised',
      '--pm-lift-floating',
      '--pm-lift-overlay',
      '--pm-lift-drawer',
      '--pm-glass-highlight',
    ]) {
      expect(design, `${token} is not defined`).toContain(`${token}:`);
    }
  });

  it('gives every lift and ring token a dark value', () => {
    // A tinted fill with no dark override emits its LIGHT value on a dark panel.
    // That is the bug the ticket calls out, so it must not come back.
    const darkBlocks = [...design.matchAll(/\[data-theme='dark'\]\s*\{([^}]*)\}/g)]
      .map((m) => m[1] ?? '')
      .join('\n');
    for (const token of [
      '--pm-lift-resting',
      '--pm-lift-raised',
      '--pm-lift-floating',
      '--pm-lift-overlay',
      '--pm-lift-drawer',
      '--pm-glass-highlight',
      '--pm-ring-focus',
      '--pm-ring-neutral',
      '--pm-ring-pos',
      '--pm-ring-warn',
      '--pm-ring-err',
    ]) {
      expect(darkBlocks, `${token} has no dark value`).toContain(`${token}:`);
    }
  });

  it('keeps hand-written box-shadows to the handful that are not elevation', () => {
    // Not zero, and deliberately so: hairline substitutes (`0 1px 0 var(--hairline)`),
    // inset indicator bars, coloured brand GLOWS and keyframe pulses are not
    // heights, and forcing them onto the scale would flatten a real distinction.
    // The budget exists so that number can only go DOWN without a conversation.
    // The 11 that remain: four brand glows, two hairline substitutes, an avatar
    // cutout ring, an inset indicator bar, and three keyframe pulse steps.
    const raw = declarationsOutsideRoot(design, 'box-shadow').filter(
      (body) => !body.includes('var(--pm-') && body.trim() !== 'none',
    );
    expect(raw.length).toBeLessThanOrEqual(11);
  });

  it('has retired the legacy --pm-shadow-* values into aliases', () => {
    // They still exist (class names stay, ~51 call sites), but as pointers at the
    // scale — not as a second, independently-drifting set of values.
    for (const alias of ['--pm-shadow-sm', '--pm-shadow-lg', '--pm-shadow-md']) {
      const decl = design.match(new RegExp(`${alias}: ([^;]*);`))?.[1] ?? '';
      expect(decl, `${alias} should alias the lift scale`).toContain('var(--pm-lift-');
    }
  });

  it('no longer defines a shadow token that has no dark value', () => {
    // --pm-shadow-xl lived in design-extras.css with no dark counterpart, and
    // --pm-line-strong there silently shadowed design.css's THEMED token by load
    // order, disabling its dark value for everything resolved after it.
    expect(extras).not.toContain('--pm-shadow-xl:');
    expect(extras).not.toContain('--pm-line-strong:');
  });
});
