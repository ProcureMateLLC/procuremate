import type { MouseEvent } from 'react';

/** View-only state over the current authorized snapshot. Next integrates the
 * native history API with useSearchParams without an RSC navigation. */
export function updateRestockQuery(
  key: 'filter' | 'q' | 'repeat',
  value: string | null,
  mode: 'push' | 'replace' = 'push',
) {
  // Read at execution time: a pending search debounce must not undo a newer filter.
  const url = new URL(window.location.href);
  if (value) url.searchParams.set(key, value);
  else url.searchParams.delete(key);
  window.history[mode === 'push' ? 'pushState' : 'replaceState'](
    null,
    '',
    url.pathname + url.search + url.hash,
  );
}

export function navigateRestockView(event: MouseEvent<HTMLAnchorElement>) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    event.currentTarget.target === '_blank'
  )
    return;
  const url = new URL(event.currentTarget.href);
  if (url.origin !== window.location.origin || url.pathname !== window.location.pathname) return;
  event.preventDefault();
  window.history.pushState(null, '', url.pathname + url.search + url.hash);
}
