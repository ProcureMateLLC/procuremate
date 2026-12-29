import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAMERA_AREA_CHECK_SENTENCE,
  CAMERA_PLACEMENT_HEADING,
  CAMERA_PLACEMENT_STEPS,
  CAMERA_POSITION_SENTENCE,
  CAMERA_SHELF_SENTENCE,
} from '../camera-placement-copy';

// The Helper's own setup page (the bridge on the facility computer) is where
// these sentences come from. Read it from this checkout so a wording change on
// either side fails here; camera-checker runs this file on every agent change.
const HELPER_SETUP_PAGE = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'agent',
  'procuremate_agent',
  'bridge',
  'server.py',
);

const helperSource = readFileSync(HELPER_SETUP_PAGE, 'utf8');

describe('camera placement copy', () => {
  it('lists the placement sentences in setup order under one heading', () => {
    expect(CAMERA_PLACEMENT_HEADING).toBe('Before you set up');
    expect(CAMERA_PLACEMENT_STEPS).toEqual([
      CAMERA_SHELF_SENTENCE,
      CAMERA_POSITION_SENTENCE,
      CAMERA_AREA_CHECK_SENTENCE,
    ]);
  });

  it('keeps the Helper’s staff-only shelf sentence verbatim', () => {
    expect(CAMERA_SHELF_SENTENCE).toBe(
      'Point the camera at a staff-only supply shelf, away from customers, residents and patients, and never at a medication room.',
    );
    expect(helperSource).toContain(CAMERA_SHELF_SENTENCE);
  });

  it('keeps the Helper’s placement sentence verbatim', () => {
    expect(CAMERA_POSITION_SENTENCE).toBe(
      'Keep hands and product labels clearly visible, with room around the box for items entering or leaving.',
    );
    expect(helperSource).toContain(CAMERA_POSITION_SENTENCE);
  });

  it('keeps the Helper’s outlined-area check verbatim', () => {
    expect(CAMERA_AREA_CHECK_SENTENCE).toBe(
      'Check that the cabinet and the product label are inside the outlined area.',
    );
    expect(helperSource).toContain(CAMERA_AREA_CHECK_SENTENCE);
  });

  it('finds every web sentence as its own paragraph on the Helper’s page', () => {
    for (const sentence of CAMERA_PLACEMENT_STEPS) {
      expect(helperSource).toContain(`<p>${sentence}</p>`);
    }
  });
});
