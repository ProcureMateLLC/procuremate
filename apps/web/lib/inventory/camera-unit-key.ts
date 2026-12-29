/**
 * A unit as the camera suggestion gate compares it: the TypeScript twin of
 * `camera_attribution.camera_unit_key` (migration 20261011160123), which the gate
 * in 20261013033052 applies to the unit a room item is counted in (its room unit
 * when set, else the shared product's) and to the package the camera read. That
 * gate also allows valid counted `individual` evidence for an `each` item even
 * when the package key differs. This module implements the key fold, not that
 * exception or the full gate.
 *
 * Pure. The fold list is pinned to the deployed profile of
 * `fixtures/camera/catalog-gate-cases.json` by this module's test, so a web
 * card and the database use the same unit keys.
 * `each` and its synonyms are one-at-a-time units; `case`, `pack` and every
 * other unit the camera cannot report stay as they are (D3).
 */

/** The deployed folds: every source unit keys as the package word it is listed under. */
export const CAMERA_UNIT_FOLDS: Readonly<Record<string, readonly string[]>> = {
  each: ['ea', 'unit', 'units', 'pc', 'pcs', 'piece', 'pieces'],
  bottle: ['bottles', 'btl', 'btls', 'jar', 'jars'],
  box: ['boxes', 'bx'],
  can: ['cans'],
  carton: ['cartons', 'ctn'],
  bag: ['bags'],
  packet: ['packets', 'pkt', 'pkts'],
};

const KEY_OF: ReadonlyMap<string, string> = new Map(
  Object.entries(CAMERA_UNIT_FOLDS).flatMap(([key, sources]) =>
    sources.map((source) => [source, key] as const),
  ),
);

/**
 * POSIX `[[:space:]]` as Postgres reads it in CI's C.UTF-8 locale: ASCII
 * whitespace and the Unicode separators that are not no-break (NFKC has already
 * made a no-break space an ordinary one).
 */
const SPACE_CODES = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
  0x2006, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x205f, 0x3000,
];
const SPACE_RUN = new RegExp(`[${String.fromCodePoint(...SPACE_CODES)}]+`, 'g');

/** `public.camera_product_text`: NFKC, whitespace runs to one space, spaces trimmed, lower case. */
export function cameraProductText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(SPACE_RUN, ' ')
    .replace(/^ +| +$/g, '')
    .toLowerCase();
}

/** The key the gate compares, or null for a missing unit (the SQL function is strict). */
export function cameraUnitKey(unit: string | null | undefined): string | null {
  if (unit === null || unit === undefined) return null;
  const text = cameraProductText(unit);
  return KEY_OF.get(text) ?? text;
}

function spaceTrimmed(value: string | null | undefined): string {
  return (value ?? '').replace(/^ +| +$/g, '');
}

/**
 * The unit a room row's count is in, as the gate reads it (20261013033052): its
 * room unit when that is not blank after trimming spaces (`btrim` trims nothing
 * else), else the shared product's; null when neither is set.
 */
export function effectiveUnit(
  roomUnit: string | null | undefined,
  canonicalUnit: string | null | undefined,
): string | null {
  return spaceTrimmed(roomUnit) || spaceTrimmed(canonicalUnit) || null;
}

/** True for a unit counted one at a time: each, ea, unit(s), pc(s), piece(s). */
export function isOneToOneUnit(unit: string | null | undefined): boolean {
  return cameraUnitKey(unit) === 'each';
}

/**
 * The package words a camera reading can name: the clip contract's
 * PACKAGE_TYPES in lib/vision/clip-recognition.ts (this module's test pins the
 * two together). `jar` keys as `bottle`.
 */
export const CAMERA_PACKAGE_WORDS = [
  'each',
  'bag',
  'bottle',
  'box',
  'can',
  'carton',
  'jar',
  'packet',
] as const;

const CAMERA_PACKAGE_KEYS: ReadonlySet<string | null> = new Set(
  CAMERA_PACKAGE_WORDS.map((word) => cameraUnitKey(word)),
);

/**
 * True when a camera reading can ever match an item counted in this unit: its
 * key is a package word's key. Any other unit (case, pack, lb, …) gives every
 * reading a unit_mismatch, so the camera never updates that item's count.
 */
export function cameraCanCountIn(unit: string | null | undefined): boolean {
  return CAMERA_PACKAGE_KEYS.has(cameraUnitKey(unit));
}
