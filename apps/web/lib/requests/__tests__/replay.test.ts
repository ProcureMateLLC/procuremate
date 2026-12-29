import { describe, expect, it } from 'vitest';
import { isRequestReplay, type RequestCommand, type RequestStatus } from '../replay';

describe('isRequestReplay', () => {
  it.each<[RequestCommand, RequestStatus]>([
    ['approve', 'approved'],
    ['decline', 'denied'],
    ['send', 'in_transit'],
    ['receive', 'received'],
  ])('treats %s on a %s request as already done', (command, status) => {
    expect(isRequestReplay(command, status)).toBe(true);
  });

  // A request that moved past the state a command produces still proves that
  // command happened, so a late retry is a replay rather than a conflict.
  it.each<[RequestCommand, RequestStatus]>([
    ['approve', 'in_transit'],
    ['approve', 'received'],
    ['send', 'received'],
  ])('treats %s on a %s request as already done', (command, status) => {
    expect(isRequestReplay(command, status)).toBe(true);
  });

  it.each<[RequestCommand, RequestStatus]>([
    ['approve', 'requested'],
    ['send', 'approved'],
    ['send', 'requested'],
    ['receive', 'in_transit'],
    ['receive', 'approved'],
    ['decline', 'requested'],
  ])('leaves %s on a %s request as a genuine refusal', (command, status) => {
    expect(isRequestReplay(command, status)).toBe(false);
  });

  // A denial is not an approval that happened, and vice versa: opposite
  // decisions must never mask each other.
  it('never reads a denial as a replay of approve, send, or receive', () => {
    expect(isRequestReplay('approve', 'denied')).toBe(false);
    expect(isRequestReplay('send', 'denied')).toBe(false);
    expect(isRequestReplay('receive', 'denied')).toBe(false);
  });

  it('never reads an approval as a replay of decline', () => {
    expect(isRequestReplay('decline', 'approved')).toBe(false);
    expect(isRequestReplay('decline', 'received')).toBe(false);
  });

  // Cancelled is a different outcome from every command, not a late success.
  it.each<RequestCommand>(['approve', 'decline', 'send', 'receive'])(
    'never reads a cancelled request as a replay of %s',
    (command) => {
      expect(isRequestReplay(command, 'cancelled')).toBe(false);
    },
  );
});
