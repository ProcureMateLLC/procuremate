import type {
  MobileCameraStatus,
  MobileHelperTone,
  MobileWatchPillTone,
} from '@procuremate/shared-types';

import type { StatusKind } from '../../theme/tokens';
import { formatRelativeTime } from '../argus/presentation';

/**
 * How the web hub's watch-pill tone lands on the phone's pill vocabulary.
 * Every member of the tone union is named so a new tone fails to compile
 * here instead of rendering as nothing. Green while events are landing, the
 * same green for a healthy camera that has seen events before (the hub counts
 * both as watching), a calm warning when something has stopped responding,
 * red only for a real detection error, and the bare neutral pill for a camera
 * that is watching but has never seen anything yet.
 */
export function watchPillKind(tone: MobileWatchPillTone): StatusKind {
  switch (tone) {
    case 'is-pos':
      return 'healthy';
    case 'is-aqua':
      return 'healthy';
    case 'is-warn':
      return 'low';
    case 'is-err':
      return 'critical';
    case null:
      return 'neutral';
  }
}

/**
 * The runtime line's pill follows the web card's tone, not the raw state: the
 * card paints two runtimes online as a warning and an old revoked runtime as
 * "Update first", and the server sends whichever tone it chose. Green for a
 * healthy runtime, a calm warning for anything that needs a person, and the
 * bare neutral pill for a runtime that was simply never installed.
 */
export function helperPillKind(tone: MobileHelperTone): StatusKind {
  switch (tone) {
    case 'is-pos':
      return 'healthy';
    case 'is-warn':
      return 'low';
    case 'is-aqua':
      return 'neutral';
  }
}

export function cameraSeenLabel(lastSeenAt: string | null, now = Date.now()): string {
  return lastSeenAt === null ? 'Never seen' : `Last seen ${formatRelativeTime(lastSeenAt, now)}`;
}

export function helperSeenLabel(lastSeenAt: string | null, now = Date.now()): string {
  return lastSeenAt === null
    ? 'Never connected'
    : `Last connection ${formatRelativeTime(lastSeenAt, now)}`;
}

export function reviewButtonLabel(count: number): string {
  return `${count} to review`;
}

/** The hub's own explanation for changes that matched nothing — never review work. */
export function unrecognizedLabel(count: number): string {
  return `${count} ${count === 1 ? 'change' : 'changes'} matched nothing in this room`;
}

export function coverageLabel(coverage: MobileCameraStatus['coverage']): string {
  return `Watching ${coverage.watching} of ${coverage.total}`;
}
