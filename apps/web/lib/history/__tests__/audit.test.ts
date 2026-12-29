import { describe, expect, it } from 'vitest';
import {
  actionLabel,
  categoryLabel,
  groupAuditRows,
  isDestructive,
  summarizeMetadata,
} from '../audit';

const event = {
  id: 'latest',
  action: 'camera_added',
  actor_email: 'alex@example.com',
  target_type: 'camera',
  target_id: 'camera-1',
};

describe('audit presentation shared by web and handheld', () => {
  it('keeps the web labels and humanizes low-level actions', () => {
    expect(actionLabel('camera_added', 'camera')).toBe('Added a camera');
    expect(actionLabel('insert', 'inventory_item')).toBe('Added inventory item');
    expect(actionLabel('update', null)).toBe('Updated a record');
    expect(actionLabel('update', 'room_qr')).toBe('Updated a room QR code');
    expect(actionLabel('soft_delete', 'room')).toBe('Removed room');
    expect(actionLabel('a_new_action', null)).toBe('A new action');
    expect(categoryLabel('room_camera_set')).toBe('Locations');
    expect(categoryLabel('a_new_action')).toBe('Activity');
  });

  it('summarizes scalar metadata without exposing JSON objects', () => {
    expect(
      summarizeMetadata({
        room_name: 'Supply',
        quantity: 0,
        enabled: false,
        old: null,
        diff: {},
        items: [],
      }),
    ).toBe('room name: Supply · quantity: 0 · enabled: false');
  });

  it('collapses only adjacent runs, preserving the latest representative and input', () => {
    const rows = [
      event,
      { ...event, id: 'older' },
      { ...event, id: 'other', target_id: 'camera-2' },
      { ...event, id: 'oldest' },
    ];
    expect(groupAuditRows(rows)).toEqual([
      { row: event, count: 2 },
      { row: rows[2], count: 1 },
      { row: rows[3], count: 1 },
    ]);
    expect(rows).toHaveLength(4);
    expect(groupAuditRows([])).toEqual([]);
  });

  it.each(['action', 'actor_email', 'target_type', 'target_id'] as const)(
    'keeps separate rows when %s differs',
    (field) => {
      expect(groupAuditRows([event, { ...event, [field]: 'different' }])).toHaveLength(2);
    },
  );

  it('uses the same destructive-action warning on both surfaces', () => {
    expect(isDestructive('room_deleted')).toBe(true);
    expect(isDestructive('monitoring_paused')).toBe(true);
    expect(isDestructive('room_created')).toBe(false);
  });
});
