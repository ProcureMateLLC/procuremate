/**
 * The `pm:mate-ask` browser event — the typed seam any surface uses to open the
 * Argus assistant pre-loaded with a context-specific question. Mirrors the bare
 * `pm:mate-attach` event (which opens Argus into the file picker) but carries a
 * prompt so the listener can auto-send it. `MateSearchBar` is the sole listener;
 * `dispatchMateAsk` is the sole producer helper.
 */

export const MATE_ASK_EVENT = 'pm:mate-ask';

export interface MateAskDetail {
  /** Natural-language question to send to Argus on the user's behalf. */
  prompt: string;
}

/** Open Argus and auto-send `prompt`. No-op outside the browser (SSR-safe). */
export function dispatchMateAsk(prompt: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<MateAskDetail>(MATE_ASK_EVENT, { detail: { prompt } }));
}
