import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAMERA_PACKAGE_WORDS,
  CAMERA_UNIT_FOLDS,
  cameraCanCountIn,
  cameraProductText,
  cameraUnitKey,
  isOneToOneUnit,
} from '../camera-unit-key';

// The shared case file the database (generated pgTAP) and the Python replica
// answer alike. Read from this checkout, so a fold added on either side fails here.
const CASES = JSON.parse(
  readFileSync(
    join(__dirname, '..', '..', '..', '..', '..', 'fixtures', 'camera', 'catalog-gate-cases.json'),
    'utf8',
  ),
) as {
  profiles: Record<string, { folds: Record<string, string[]> }>;
  text_cases: {
    id: string;
    input: string;
    locale_sensitive?: boolean;
    expect: Record<string, string>;
  }[];
};
const DEPLOYED = 'room-unit-v1';

describe('cameraUnitKey', () => {
  it('folds exactly what the deployed gate folds', () => {
    expect(CAMERA_UNIT_FOLDS).toEqual(CASES.profiles[DEPLOYED]!.folds);
  });

  it.each(CASES.text_cases.filter((testCase) => !testCase.locale_sensitive))(
    'keys $id as the database does',
    (testCase) => {
      expect(cameraProductText(testCase.input)).toBe(testCase.expect['155026']);
      // room-unit-v1 keys units as synonyms-v2 does; text cases name the key rules.
      expect(cameraUnitKey(testCase.input)).toBe(testCase.expect['synonyms-v2']);
    },
  );

  it('has no key for a missing unit, as the strict SQL function returns null', () => {
    expect(cameraUnitKey(null)).toBeNull();
    expect(cameraUnitKey(undefined)).toBeNull();
    expect(cameraUnitKey('')).toBe('');
  });
});

describe('isOneToOneUnit', () => {
  it('is the each family and nothing else', () => {
    for (const unit of [' EA ', 'Pcs', 'units', 'each', 'piece', 'PC']) {
      expect(isOneToOneUnit(unit)).toBe(true);
    }
    for (const unit of ['case', 'bottle', 'pack', 'pair', '', null, undefined, 'ea.']) {
      expect(isOneToOneUnit(unit)).toBe(false);
    }
    expect(CASES.profiles[DEPLOYED]!.folds.each).toEqual([
      'ea',
      'unit',
      'units',
      'pc',
      'pcs',
      'piece',
      'pieces',
    ]);
  });
});

// The package words the clip model may answer with (lib/vision/clip-recognition.ts,
// PACKAGE_TYPES). Read from source so a word added there fails here first.
const CLIP_PACKAGE_TYPES = (() => {
  const source = readFileSync(join(__dirname, '..', '..', 'vision', 'clip-recognition.ts'), 'utf8');
  const list = /const PACKAGE_TYPES = \[([^\]]*)\] as const;/.exec(source)?.[1];
  if (!list) throw new Error('PACKAGE_TYPES not found in clip-recognition.ts');
  return [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]);
})();

describe('cameraCanCountIn', () => {
  it('lists exactly the package words the clip model can name', () => {
    expect([...CAMERA_PACKAGE_WORDS].sort()).toEqual([...CLIP_PACKAGE_TYPES].sort());
  });

  it('accepts every package word and the synonyms the gate folds into one', () => {
    for (const unit of [...CAMERA_PACKAGE_WORDS, 'Bottles', ' EA ', 'jars', 'pkt', 'ctn', 'bags']) {
      expect(cameraCanCountIn(unit)).toBe(true);
    }
  });

  it('refuses units the camera never reports, which opt an item out of camera updates', () => {
    for (const unit of [
      'case',
      'cases',
      'pack',
      'Pack',
      'lb',
      'kg',
      'dozen',
      '',
      null,
      undefined,
    ]) {
      expect(cameraCanCountIn(unit)).toBe(false);
    }
  });
});
