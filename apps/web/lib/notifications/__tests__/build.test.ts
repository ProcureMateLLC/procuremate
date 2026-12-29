import { describe, it, expect } from 'vitest';
import {
  askedNotification,
  answeredNotification,
  reviewQueueNotification,
  standingNotification,
} from '@/lib/notifications/build';

const ORG = 'org-1';
const USER = 'user-1';

describe('askedNotification', () => {
  it('names the person and the quantity when both are known', () => {
    const n = askedNotification({
      organizationId: ORG,
      userId: USER,
      askerName: 'Alex Stone',
      itemName: 'Nitrile Gloves',
      quantity: 12,
      roomName: 'Room 3',
      buildingName: 'Main Building',
      roomId: 'room-3',
    });
    expect(n.title).toBe('Alex Stone asked for Nitrile Gloves × 12');
    expect(n.kind).toBe('request_asked');
    expect(n.context).toBe('Room 3 · Main Building');
    // Required: every notice must go somewhere.
    expect(n.href).toBe('/requests');
    expect(n.organization_id).toBe(ORG);
    expect(n.user_id).toBe(USER);
  });

  it('drops the "× 1" tax for a single unit', () => {
    const n = askedNotification({
      organizationId: ORG,
      userId: USER,
      askerName: 'Alex',
      itemName: 'Mop',
      quantity: 1,
      roomName: 'Closet',
      buildingName: null,
      roomId: 'r',
    });
    expect(n.title).toBe('Alex asked for Mop');
    expect(n.context).toBe('Closet');
  });

  it('falls back to "Someone" when the asker left no name', () => {
    const n = askedNotification({
      organizationId: ORG,
      userId: USER,
      askerName: '',
      itemName: 'Soap',
      quantity: 4,
      roomName: 'Ward',
      buildingName: null,
      roomId: 'r',
    });
    expect(n.title).toBe('Someone asked for Soap × 4');
  });

  it('folds asks from the same room under one collapse key', () => {
    const a = askedNotification({
      organizationId: ORG,
      userId: USER,
      askerName: 'A',
      itemName: 'X',
      quantity: 1,
      roomName: 'Room 3',
      buildingName: null,
      roomId: 'room-3',
    });
    const b = askedNotification({
      organizationId: ORG,
      userId: USER,
      askerName: 'B',
      itemName: 'Y',
      quantity: 1,
      roomName: 'Room 3',
      buildingName: null,
      roomId: 'room-3',
    });
    expect(a.collapse_key).toBe('ask:room-3');
    expect(a.collapse_key).toBe(b.collapse_key);
  });
});

describe('answeredNotification', () => {
  it('reads as a decision on your request, standing on its own', () => {
    const n = answeredNotification({
      organizationId: ORG,
      userId: USER,
      deciderName: 'Julia',
      itemName: 'Gloves',
      decision: 'approved',
      requestId: 'req-9',
      roomName: 'Room 3',
    });
    expect(n.title).toBe('Julia approved your request for Gloves');
    expect(n.kind).toBe('request_answered');
    expect(n.href).toBe('/requests');
    // Unique per request — a decision never folds into another.
    expect(n.collapse_key).toBe('answered:req-9');
  });

  it('uses plain "declined" for a denial', () => {
    const n = answeredNotification({
      organizationId: ORG,
      userId: USER,
      deciderName: 'Chris',
      itemName: 'Masks',
      decision: 'denied',
      requestId: 'r',
      roomName: null,
    });
    expect(n.title).toBe('Chris declined your request for Masks');
    expect(n.context).toBeNull();
  });
});

describe('standingNotification', () => {
  it('pluralises offline cameras and folds them under one key', () => {
    expect(
      standingNotification({ organizationId: ORG, userId: USER, kind: 'camera_offline', count: 3 }),
    ).toMatchObject({ title: '3 cameras are offline', collapse_key: 'camera_offline' });
  });

  it('points offline notices at the camera page', () => {
    expect(
      standingNotification({ organizationId: ORG, userId: USER, kind: 'camera_offline', count: 1 }),
    ).toMatchObject({ title: '1 camera is offline', href: '/camera' });
  });
});

describe('reviewQueueNotification', () => {
  it('is the one folded review-queue row for a person, with the words it was given', () => {
    expect(
      reviewQueueNotification({
        organizationId: ORG,
        userId: USER,
        title: 'Camera: 2 changes to review',
        href: '/inventory/review',
      }),
    ).toEqual({
      organization_id: ORG,
      user_id: USER,
      kind: 'needs_review',
      title: 'Camera: 2 changes to review',
      context: null,
      href: '/inventory/review',
      collapse_key: 'needs_review',
    });
  });
});
