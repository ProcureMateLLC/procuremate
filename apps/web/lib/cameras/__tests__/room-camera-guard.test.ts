import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  countsAsRoomView,
  ROOM_HAS_CAMERA_CODE,
  ROOM_HAS_MULTIPLE_CAMERAS_CODE,
  ROOM_HAS_MULTIPLE_CAMERAS_MESSAGE,
  roomHasCameraRefusal,
  sharedRoomMessage,
} from '../room-camera-guard';

const MIGRATION = join(
  __dirname,
  '../../../../../supabase/migrations/20261018190000_camera_review_dead_ends.sql',
);

describe('room camera guard', () => {
  it('counts every network camera as a view of its room, never a retired browser camera', () => {
    expect(countsAsRoomView('rtsp')).toBe(true);
    expect(countsAsRoomView('webcam')).toBe(false);
    expect(countsAsRoomView('phone')).toBe(false);
  });

  it('cites the database refusal it reads (set_room_camera, 20261018190000)', () => {
    // If the migration's sentence changes, this pin fails before the routes
    // silently fall back to a generic 409 'conflict'.
    expect(readFileSync(MIGRATION, 'utf8')).toContain(
      "raise exception 'conflict: % already has a camera. Replace it or choose another room.',v_room_name;",
    );
  });

  it('reads the database refusal as the sentence without its prefix', () => {
    expect(
      roomHasCameraRefusal(
        'conflict: Pantry already has a camera. Replace it or choose another room.',
      ),
    ).toBe('Pantry already has a camera. Replace it or choose another room.');
    // A room name may itself contain a colon or the word camera.
    expect(
      roomHasCameraRefusal(
        'conflict: Camera room: east already has a camera. Replace it or choose another room.',
      ),
    ).toBe('Camera room: east already has a camera. Replace it or choose another room.');
  });

  it('leaves every other refusal to the generic mapping', () => {
    expect(roomHasCameraRefusal('conflict: camera allowance reached')).toBeNull();
    expect(roomHasCameraRefusal('forbidden: room not found in org')).toBeNull();
    expect(roomHasCameraRefusal(undefined)).toBeNull();
    expect(roomHasCameraRefusal('')).toBeNull();
  });

  it('names who acts and what to do for a room that already holds two', () => {
    expect(sharedRoomMessage('Pantry')).toBe(
      'Pantry has more than one camera, so readings here can’t change counts. Move or remove one camera.',
    );
    expect(ROOM_HAS_MULTIPLE_CAMERAS_MESSAGE).toContain('Move or remove one camera');
    expect(ROOM_HAS_CAMERA_CODE).toBe('room_has_camera');
    expect(ROOM_HAS_MULTIPLE_CAMERAS_CODE).toBe('room_has_multiple_cameras');
  });
});
