import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Readers shared by the design governance tests.
 *
 * Every governance test reads the stylesheets and components as TEXT. jsdom
 * does not resolve custom properties across files, and the thing under test is
 * the source convention, not the computed style.
 */
export const WEB_ROOT = join(__dirname, '..', '..', '..');
const APP = join(WEB_ROOT, 'app', '(app)');

export const STYLESHEETS = {
  design: readFileSync(join(APP, 'design.css'), 'utf8'),
  extras: readFileSync(join(APP, 'design-extras.css'), 'utf8'),
  globals: readFileSync(join(WEB_ROOT, 'app', 'globals.css'), 'utf8'),
};

export function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * The sheet with its `--pm-*` token definitions removed. Token definitions are
 * the one place a raw value is correct, since that is what a token is.
 */
export function withoutTokenDefinitions(css: string): string {
  return css.replace(/^\s*--pm-[a-z-]+:[^;]*;/gm, '');
}

export type CssRule = { selector: string; body: string };

/**
 * Every innermost `selector { body }`, including rules nested in `@media` and
 * `@supports`. Comments are stripped first, so a commented-out rule is not one.
 */
export function cssRules(css: string): CssRule[] {
  const rules: CssRule[] = [];
  for (const m of stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    // Drop any statement (`@import …;`) that sits between two rules.
    const selector = (m[1] ?? '').replace(/^[\s\S]*;/, '').trim();
    rules.push({ selector, body: m[2] ?? '' });
  }
  return rules;
}

/** The values of one property (or every property matching a pattern) in a rule body. */
export function values(body: string, property: string | RegExp): string[] {
  const out: string[] = [];
  for (const decl of body.split(';')) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const name = decl.slice(0, colon).trim();
    const matches =
      typeof property === 'string' ? name === property : new RegExp(property).test(name);
    if (matches) out.push(decl.slice(colon + 1).trim());
  }
  return out;
}

function normaliseHex(hex: string): string {
  const h = hex.toLowerCase();
  if (h.length === 4) return `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
  return h;
}

/**
 * Hex colour tokens by theme. Light is the first `:root` definition of each
 * token; dark is the last `[data-theme='dark']` one. Aliases (`var(--x)`) are
 * followed within a theme, and dark falls back to light when it has no value.
 */
export function themeHex(css: string): { light: Map<string, string>; dark: Map<string, string> } {
  const rawLight = new Map<string, string>();
  const rawDark = new Map<string, string>();
  for (const rule of cssRules(css)) {
    const target =
      rule.selector === ':root'
        ? rawLight
        : rule.selector === "[data-theme='dark']" || rule.selector === ":root[data-theme='dark']"
          ? rawDark
          : null;
    if (!target) continue;
    for (const m of rule.body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) {
      const name = m[1] ?? '';
      if (target === rawLight && rawLight.has(name)) continue;
      target.set(name, (m[2] ?? '').trim());
    }
  }
  const resolve = (raw: Map<string, string>, fallback: Map<string, string> | null) => {
    const lookup = (name: string, seen: Set<string>): string | null => {
      if (seen.has(name)) return null;
      seen.add(name);
      const value = raw.get(name) ?? fallback?.get(name);
      if (!value) return null;
      const hex = value.match(/^#[0-9a-fA-F]{6}\b|^#[0-9a-fA-F]{3}\b/)?.[0];
      if (hex) return normaliseHex(hex);
      const alias = value.match(/^var\(\s*(--[\w-]+)\s*\)$/)?.[1];
      return alias ? lookup(alias, seen) : null;
    };
    const out = new Map<string, string>();
    for (const name of new Set([...raw.keys(), ...(fallback?.keys() ?? [])])) {
      const hex = lookup(name, new Set());
      if (hex) out.set(name, hex);
    }
    return out;
  };
  return { light: resolve(rawLight, null), dark: resolve(rawDark, rawLight) };
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

/** WCAG contrast ratio between two `#rrggbb` colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(normaliseHex(a)), luminance(normaliseHex(b))].sort(
    (x, y) => y - x,
  ) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Which custom properties each custom property refers to. A property that
 * refers to itself, directly or through others, is invalid at computed-value
 * time, and every declaration using it falls back silently.
 */
export function referenceGraph(css: string): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const m of css.matchAll(/(--[\w-]+)\s*:([^;{}]*);/g)) {
    const name = m[1] ?? '';
    const refs = graph.get(name) ?? new Set<string>();
    for (const ref of (m[2] ?? '').matchAll(/var\(\s*(--[\w-]+)/g)) refs.add(ref[1] ?? '');
    graph.set(name, refs);
  }
  return graph;
}

/** The first reference cycle in the graph, as a path that ends where it starts. */
export function findCycle(graph: Map<string, Set<string>>): string[] | null {
  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];
  const visit = (node: string): string[] | null => {
    if (state.get(node) === 'done') return null;
    if (state.get(node) === 'visiting') return [...path.slice(path.indexOf(node)), node];
    state.set(node, 'visiting');
    path.push(node);
    for (const next of graph.get(node) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    path.pop();
    state.set(node, 'done');
    return null;
  };
  for (const node of graph.keys()) {
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Class prefixes whose rules may use only tokens (type, spacing). The list
 * grows as screens are migrated; everything outside it is held by budgets.
 */
export const CORE_SELECTOR_PREFIXES: string[] = ['pm-page-head', 'pm-back-link'];

/** True when any class in the selector belongs to a migrated (core) prefix. */
export function isCoreRule(selector: string): boolean {
  for (const m of selector.matchAll(/\.([\w-]+)/g)) {
    const cls = m[1] ?? '';
    if (CORE_SELECTOR_PREFIXES.some((p) => cls === p || cls.startsWith(`${p}-`))) return true;
  }
  return false;
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules' || name === 'home-redesign') continue;
      walk(full, out);
    } else if (/\.(tsx?|jsx?)$/.test(name) && !/\.test\./.test(name)) {
      out.push(full);
    }
  }
}

let shellSourcesCache: { path: string; text: string }[] | null = null;

/**
 * The source files rendered inside the app shell: `app/(app)/**`, the guest
 * room pages under `app/r/**`, and `components/**` except the marketing landing
 * page (`components/home-redesign`, its own token set). Tests are excluded.
 */
export function inShellSources(): { path: string; text: string }[] {
  if (shellSourcesCache) return shellSourcesCache;
  const files: string[] = [];
  for (const root of [APP, join(WEB_ROOT, 'app', 'r'), join(WEB_ROOT, 'components')]) {
    walk(root, files);
  }
  shellSourcesCache = files.map((full) => ({
    path: relative(WEB_ROOT, full).split(sep).join('/'),
    text: readFileSync(full, 'utf8'),
  }));
  return shellSourcesCache;
}

/** Component files of the migrated screens, held to the strict inline rules. */
export const CORE_TSX_FILES: string[] = [];
