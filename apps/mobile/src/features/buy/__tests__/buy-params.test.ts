import { parseBuyParams, replaceBuyParams } from '../buy-params';

describe('Buy URL state', () => {
  it.each(['buy', 'move', 'orders'] as const)('preserves an explicit %s tab', (tab) => {
    expect(parseBuyParams({ tab })).toEqual({ tab });
  });

  it('leaves an absent tab unset so source-backed Move-first defaulting can run', () => {
    expect(parseBuyParams({})).toEqual({ tab: null });
  });

  it.each([{ tab: 'cart' }, { tab: ['buy', 'move'] }, { tab: 'buy', product: 'item-1' }])(
    'rejects malformed or unsupported Buy URL state %#',
    (params) => {
      expect(parseBuyParams(params)).toBeNull();
    },
  );

  it('replaces the route with one canonical tab filter', () => {
    const replace = jest.fn();

    replaceBuyParams({ replace } as never, 'move');

    expect(replace).toHaveBeenCalledWith({ pathname: '/buy', params: { tab: 'move' } });
  });
});
