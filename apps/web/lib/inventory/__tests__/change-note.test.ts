import { describe, it, expect } from 'vitest';
import { humanizeChangeNote, parseRoomQrNote } from '../change-note';

describe('humanizeChangeNote (PM-285)', () => {
  it('returns null for empty/missing notes', () => {
    expect(humanizeChangeNote(null)).toBeNull();
    expect(humanizeChangeNote(undefined)).toBeNull();
    expect(humanizeChangeNote('   ')).toBeNull();
  });

  it('humanizes every known resolution-proof kind', () => {
    const cases: [string, string][] = [
      ['user_stated', 'entered manually'],
      ['user_confirmed', 'confirmed'],
      ['invoice', 'from invoice'],
      ['vision_high', 'camera detected'],
      ['vision_verified', 'camera verified'],
    ];
    for (const [kind, label] of cases) {
      expect(humanizeChangeNote(JSON.stringify({ kind, ref_id: null }))).toBe(label);
    }
  });

  it('suppresses unknown machine payloads instead of dumping them', () => {
    expect(humanizeChangeNote('{"kind":"future_proof_kind","ref_id":"x"}')).toBeNull();
    expect(humanizeChangeNote('{"foo":"bar"}')).toBeNull();
    expect(humanizeChangeNote('[1,2,3]')).toBeNull();
    // JSON-shaped but malformed — still never rendered raw.
    expect(humanizeChangeNote('{"kind": broken')).toBeNull();
  });

  it('passes plain human notes through verbatim (trimmed)', () => {
    expect(humanizeChangeNote('  Moved for the winter drive  ')).toBe('Moved for the winter drive');
    expect(humanizeChangeNote('Approved')).toBe('Approved');
  });

  it('attributes room-QR guest writes to the person who scanned', () => {
    expect(
      humanizeChangeNote(JSON.stringify({ kind: 'room_qr', action: 'consume', submitter: 'Vlad' })),
    ).toBe('Taken by Vlad (room QR)');
    // The add writer (room_qr_add_item) omits `action` — a room_qr note with none is an add.
    expect(humanizeChangeNote(JSON.stringify({ kind: 'room_qr', submitter: 'Maria' }))).toBe(
      'Added by Maria (room QR)',
    );
  });

  it('passes a guest room-QR move note (plain text, not JSON) through verbatim', () => {
    expect(humanizeChangeNote('Moved by Devon (room QR)')).toBe('Moved by Devon (room QR)');
  });
});

describe('parseRoomQrNote', () => {
  it('parses a consume note with an explicit action', () => {
    expect(
      parseRoomQrNote(JSON.stringify({ kind: 'room_qr', action: 'consume', submitter: 'Vlad' })),
    ).toEqual({ action: 'consume', submitter: 'Vlad' });
  });

  it('reads a room-QR note with no action as an add (the add writer omits it)', () => {
    expect(parseRoomQrNote(JSON.stringify({ kind: 'room_qr', submitter: 'Maria' }))).toEqual({
      action: 'add',
      submitter: 'Maria',
    });
  });

  it('rejects other kinds, unknown actions, blank submitters, and non-JSON', () => {
    expect(parseRoomQrNote(JSON.stringify({ kind: 'user_stated' }))).toBeNull();
    expect(
      parseRoomQrNote(JSON.stringify({ kind: 'room_qr', action: 'nope', submitter: 'Vlad' })),
    ).toBeNull();
    // 'move' is not a JSON note shape — moves write plain text — so it's an unknown action here.
    expect(
      parseRoomQrNote(JSON.stringify({ kind: 'room_qr', action: 'move', submitter: 'Devon' })),
    ).toBeNull();
    expect(
      parseRoomQrNote(JSON.stringify({ kind: 'room_qr', action: 'consume', submitter: '  ' })),
    ).toBeNull();
    expect(parseRoomQrNote('Moved for the drive')).toBeNull();
    expect(parseRoomQrNote(null)).toBeNull();
  });
});
