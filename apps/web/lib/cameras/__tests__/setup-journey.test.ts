import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveSetupStep, type SetupJourney, type SetupJourneyInput } from '../setup-journey';

interface FixtureCase {
  name: string;
  input: SetupJourneyInput;
  expected: SetupJourney;
}

const FIXTURES = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'fixtures',
  'contracts',
  'camera-setup-journey.fixtures.json',
);

const cases = (JSON.parse(readFileSync(FIXTURES, 'utf8')) as { cases: FixtureCase[] }).cases;

describe('deriveSetupStep', () => {
  it('has fixture cases to run (guards against a silently empty table)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(7);
  });

  it.each(cases)('$name', ({ input, expected }) => {
    expect(deriveSetupStep(input)).toEqual(expected);
  });
});
