import type { Href } from 'expo-router';

type BackRouter = Readonly<{
  back: () => void;
  canDismiss: () => boolean;
  replace: (href: Href) => void;
}>;

/**
 * "Back" for a screen inside a feature stack: pop when the nearest stack
 * holds a screen underneath, otherwise replace with the feature's own parent.
 *
 * `canDismiss` asks exactly that — the root router's `canGoBack` also counts
 * tab history, so a screen alone on its stack (a forwarded Review, a Today
 * card's item) would "go back" to the tab the person came from instead of the
 * feature it belongs to.
 */
export function goBackOrReplace(router: BackRouter, fallback: Href): void {
  if (router.canDismiss()) router.back();
  else router.replace(fallback);
}
