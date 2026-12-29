import { ids } from '../../../test/tracking-fixtures';
import {
  parseTrackParams,
  replaceTrackParams,
  updateTrackParams,
  serializeTrackParams,
} from '../track-params';

describe('Track URL state', () => {
  it('preserves the space between words and clears stale filters without replacing the screen', () => {
    expect(parseTrackParams({ q: 'hand ' })?.q).toBe('hand ');
    const setParams = jest.fn();
    updateTrackParams({ setParams }, { tab: 'rooms' });
    expect(setParams).toHaveBeenCalledWith({
      tab: 'rooms',
      q: undefined,
      building: undefined,
      room: undefined,
      status: undefined,
      verdict: undefined,
      review: undefined,
    });
  });
  it('parses and serializes the exact Inventory filter vocabulary', () => {
    const params = parseTrackParams({
      tab: 'inventory',
      q: '  gloves  ',
      building: ids.building,
      room: ids.room,
      status: 'running_low',
      verdict: 'move',
      review: 'needs_review',
    });

    expect(params).toEqual({
      tab: 'inventory',
      q: '  gloves  ',
      building: ids.building,
      room: ids.room,
      status: 'running_low',
      verdict: 'move',
      review: 'needs_review',
    });
    expect(serializeTrackParams(params!)).toEqual({
      tab: 'inventory',
      q: '  gloves  ',
      building: ids.building,
      room: ids.room,
      status: 'running_low',
      verdict: 'move',
      review: 'needs_review',
    });
  });

  it('defaults an empty query to the canonical Inventory tab', () => {
    expect(parseTrackParams({})).toEqual({ tab: 'inventory' });
  });

  it.each([
    { tab: ['inventory', 'rooms'] },
    { tab: 'inventory', unknown: 'x' },
    { tab: 'inventory', room: 'not-a-uuid' },
    { tab: 'inventory', building: 'not-a-uuid' },
    { tab: 'inventory', q: ' ' },
    { tab: 'inventory', q: 'x'.repeat(201) },
    { tab: 'rooms', q: 'gloves' },
    { tab: 'needs_review', review: 'needs_review' },
    { tab: 'unknown' },
    { tab: 'inventory', status: 'critical' },
    { tab: 'inventory', verdict: 'buy' },
    { tab: 'inventory', review: 'resolved' },
  ])('rejects malformed or ambiguous state %#', (value) => {
    expect(parseTrackParams(value)).toBeNull();
  });

  it('replaces the Track route with only serialized URL state', () => {
    const replace = jest.fn();

    replaceTrackParams({ replace } as never, { tab: 'rooms' });

    expect(replace).toHaveBeenCalledWith({ pathname: '/track', params: { tab: 'rooms' } });
  });
});
