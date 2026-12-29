import { goBackOrReplace } from '../go-back-or-replace';

it('pops the nearest stack when it holds a screen underneath', () => {
  const router = {
    back: jest.fn(),
    canDismiss: jest.fn(() => true),
    replace: jest.fn(),
  };

  goBackOrReplace(router, { pathname: '/track', params: { tab: 'inventory' } });

  expect(router.back).toHaveBeenCalledTimes(1);
  expect(router.replace).not.toHaveBeenCalled();
});

// The nearest stack being [this screen] alone is the whole test — the root
// router may still "go back" through tab history, and popping that would land
// on another tab instead of this feature's parent.
it('replaces with the safe parent destination when the nearest stack cannot pop', () => {
  const router = {
    back: jest.fn(),
    canDismiss: jest.fn(() => false),
    replace: jest.fn(),
  };

  const fallback = { pathname: '/track', params: { tab: 'inventory' } } as const;
  goBackOrReplace(router, fallback);

  expect(router.back).not.toHaveBeenCalled();
  expect(router.replace).toHaveBeenCalledWith(fallback);
});
