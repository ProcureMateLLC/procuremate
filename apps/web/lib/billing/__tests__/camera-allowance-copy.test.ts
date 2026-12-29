import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  allowanceReachedCopy,
  allSlotsInUseCopy,
  CAMERA_ALLOWANCE_DB_MESSAGE,
  CAMERA_ALLOWANCE_REACHED_CODE,
  CAMERA_ALLOWANCE_REACHED_MESSAGE,
  CAMERA_BILLING_HREF,
  hasFreeCameraSlot,
  isCameraAllowanceRefusal,
} from '../camera-allowance-copy';

const MIGRATIONS = join(__dirname, '../../../../../supabase/migrations');

describe('camera allowance copy', () => {
  it('counts a free slot only below capacity', () => {
    expect(hasFreeCameraSlot({ capacity: 1, allocated: 0 })).toBe(true);
    expect(hasFreeCameraSlot({ capacity: 1, allocated: 1 })).toBe(false);
    expect(hasFreeCameraSlot({ capacity: 0, allocated: 0 })).toBe(false);
  });

  it.each([
    '20260913132737_pm393_plan_entitlements.sql',
    '20261019233000_camera_allowance_excludes_retired_browser_cameras.sql',
  ])('recognises the capacity guard refusal in %s', (file) => {
    const sql = readFileSync(join(MIGRATIONS, file), 'utf8');
    const raised = /raise exception '(conflict: camera allowance reached[^']*)'/.exec(sql)?.[1];
    expect(raised).toBeDefined();
    expect(raised!.startsWith(CAMERA_ALLOWANCE_DB_MESSAGE)).toBe(true);
    expect(isCameraAllowanceRefusal(raised)).toBe(true);
  });

  it('leaves every other refusal alone', () => {
    expect(
      isCameraAllowanceRefusal(
        'conflict: Pantry already has a camera. Replace it or choose another room.',
      ),
    ).toBe(false);
    expect(isCameraAllowanceRefusal(undefined)).toBe(false);
  });

  it('says what to do at Start watching, and where', () => {
    expect(CAMERA_ALLOWANCE_REACHED_CODE).toBe('camera_allowance_reached');
    expect(CAMERA_ALLOWANCE_REACHED_MESSAGE).toBe(
      'All of your plan’s cameras are in use. Add a camera in Billing, then press “Start watching” again.',
    );
    expect(CAMERA_BILLING_HREF).toBe('/settings?tab=billing');
  });

  it('tells a trial it needs Pro for a second camera, and a paid plan to add a slot', () => {
    expect(allSlotsInUseCopy({ trial: false })).toEqual({
      title: 'All your plan’s cameras are in use',
      body: 'To add another camera, add one in Billing first ($100 a month). You can still fix or move a camera you already have.',
      linkLabel: 'Add a camera in Billing',
    });
    expect(allSlotsInUseCopy({ trial: true })).toEqual({
      title: 'Your trial’s camera is in use',
      body: 'The free trial includes one camera. To add another, choose Pro with a card in Billing and add a camera ($100 a month each). You can still fix or move the camera you have.',
      // A trial cannot add a camera in Billing until it chooses Pro with a card.
      linkLabel: 'Review billing',
    });
  });

  it('refuses a trial’s second camera at Start watching with what it needs', () => {
    expect(allowanceReachedCopy({ trial: true })).toEqual({
      message:
        'Your trial’s camera is in use. The free trial includes one camera. To add another, choose Pro with a card in Billing and add a camera ($100 a month each). You can still fix or move the camera you have.',
      label: 'Review billing',
    });
    expect(allowanceReachedCopy({ trial: true }).message).not.toMatch(/Add a camera in Billing/);
  });

  it('keeps the paid plan’s Start watching refusal', () => {
    expect(allowanceReachedCopy({ trial: false })).toEqual({
      message: CAMERA_ALLOWANCE_REACHED_MESSAGE,
      label: 'Add a camera in Billing',
    });
  });
});
