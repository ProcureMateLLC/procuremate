import { describe, expect, it } from 'vitest';
import { automaticChangeLabel, changeSourceText } from '@/lib/inventory/timeline';
import {
  AUTONOMOUS_MODE_OFF,
  autonomousModeChangeSchema,
  automaticChangeOf,
  changeSourceLabel,
  isAutomaticCameraChange,
  readAutonomousMode,
} from '../autonomous-mode';

const policy = {
  key: 'vision.semantic_accepted_policy',
  value: { mode: 'autonomous', accepted_by: 'u1', accepted_at: '2026-10-22T20:31:00+00:00' },
};
const on = { key: 'vision.auto_apply_enabled', value: true };

describe('readAutonomousMode', () => {
  it('is on only when both settings say so', () => {
    expect(readAutonomousMode([on, policy])).toEqual({ enabled: true });
  });

  it('is off by default, with no rows', () => {
    expect(readAutonomousMode([])).toEqual(AUTONOMOUS_MODE_OFF);
  });

  it('is off while the switch row is anything but true', () => {
    expect(readAutonomousMode([policy]).enabled).toBe(false);
    expect(readAutonomousMode([{ ...on, value: false }, policy]).enabled).toBe(false);
    expect(readAutonomousMode([{ ...on, value: 'true' }, policy]).enabled).toBe(false);
  });

  it('is off when auto-apply is on for an exact accepted policy, not autonomous mode', () => {
    const exact = {
      key: 'vision.semantic_accepted_policy',
      value: { model_id: 'm', policy_id: 'p', evaluation_receipt_sha256: 'a'.repeat(64) },
    };
    expect(readAutonomousMode([on, exact]).enabled).toBe(false);
    expect(readAutonomousMode([on]).enabled).toBe(false);
    expect(readAutonomousMode([on, { ...policy, value: null }]).enabled).toBe(false);
  });
});

describe('autonomousModeChangeSchema', () => {
  it('accepts the RPC answer and refuses anything else', () => {
    expect(
      autonomousModeChangeSchema.safeParse({ enabled: true, changed_at: '2026-10-22T20:31:00Z' })
        .success,
    ).toBe(true);
    expect(autonomousModeChangeSchema.safeParse({ enabled: 'yes' }).success).toBe(false);
    expect(autonomousModeChangeSchema.safeParse(null).success).toBe(false);
  });
});

describe('automatic camera changes in Activity', () => {
  const automatic = { source: 'camera', actorId: null, inferenceResultId: 'r1' };

  it('is a camera change no person approved', () => {
    expect(isAutomaticCameraChange(automatic)).toBe(true);
    expect(isAutomaticCameraChange({ ...automatic, actorId: 'u1' })).toBe(false);
    expect(isAutomaticCameraChange({ ...automatic, inferenceResultId: null })).toBe(false);
    expect(isAutomaticCameraChange({ ...automatic, source: 'manual' })).toBe(false);
  });

  it('names the camera that did it', () => {
    expect(automaticChangeLabel('Pantry')).toBe('Updated automatically by Pantry');
    expect(automaticChangeLabel(null)).toBe('Updated automatically by a camera');
  });

  it('labels only automatic rows, and leaves every other source its own label', () => {
    const names = new Map([['r1', 'Pantry 2']]);
    expect(changeSourceLabel(automatic, names)).toBe('Updated automatically by Pantry 2');
    expect(changeSourceLabel({ ...automatic, inferenceResultId: 'r9' }, names)).toBe(
      'Updated automatically by a camera',
    );
    expect(changeSourceLabel({ ...automatic, actorId: 'u1' }, names)).toBe('Camera');
    expect(changeSourceLabel({ source: 'manual', actorId: null }, names)).toBe('Manual adjustment');
  });

  it('gives every surface the same attribution and label', () => {
    const names = new Map([['r1', 'Pantry']]);
    expect(automaticChangeOf(automatic, names)).toEqual({ camera: 'Pantry' });
    expect(automaticChangeOf({ ...automatic, inferenceResultId: 'r9' }, names)).toEqual({
      camera: null,
    });
    expect(automaticChangeOf({ ...automatic, actorId: 'u1' }, names)).toBeNull();
    expect(changeSourceText('camera', { camera: 'Pantry' })).toBe(
      'Updated automatically by Pantry',
    );
    expect(changeSourceText('camera', null)).toBe('Camera');
    expect(changeSourceText('camera')).toBe('Camera');
  });
});
