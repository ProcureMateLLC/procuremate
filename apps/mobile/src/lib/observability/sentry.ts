import * as Sentry from '@sentry/react-native';
import Constants from 'expo-constants';

import { DISABLED_DIAGNOSTIC_IP, scrubNativeEvent, type ScrubbableEvent } from './scrub';

/**
 * Native crash and error reporting.
 *
 * Off unless a DSN is configured, matching the web app — a build without one
 * reports nothing rather than failing. JavaScript events and performance
 * transactions pass through the privacy filter. Native SDK events also require
 * processor-side scrubbing; JavaScript hooks do not intercept those reports.
 */

export type SentryInitializer = (options: Parameters<typeof Sentry.init>[0]) => void;

function readSentryDsn(): string | undefined {
  const dsn = Constants.expoConfig?.extra?.sentryDsn;
  return typeof dsn === 'string' && dsn.trim() !== '' ? dsn : undefined;
}

export function initNativeObservability({
  dsn = readSentryDsn(),
  environment = __DEV__ ? 'development' : 'production',
  init = Sentry.init as SentryInitializer,
}: Readonly<{
  dsn?: string | undefined;
  environment?: string;
  init?: SentryInitializer;
}> = {}): boolean {
  if (dsn === undefined) return false;

  init({
    dsn,
    environment,
    // Exclude automatic PII and visual attachments. The hooks below also
    // remove request contents and sensitive values from JavaScript diagnostics.
    sendDefaultPii: false,
    attachScreenshot: false,
    attachViewHierarchy: false,
    tracesSampleRate: 0.1,
    beforeSend: (event) => scrubNativeEvent(event as ScrubbableEvent) as typeof event,
    beforeSendTransaction: (event) => scrubNativeEvent(event as ScrubbableEvent) as typeof event,
    beforeSendSpan: (span) => {
      const [scrubbed] = scrubNativeEvent({ spans: [span] }).spans;
      return (scrubbed ?? span) as typeof span;
    },
    beforeBreadcrumb: (breadcrumb) => {
      const [scrubbed] = scrubNativeEvent({ breadcrumbs: [breadcrumb] }).breadcrumbs ?? [];
      return scrubbed === undefined ? breadcrumb : { ...breadcrumb, ...scrubbed };
    },
  });

  // setUser synchronizes to the native SDK too. JavaScript event filters alone
  // cannot prevent the backend from inferring IP/geolocation for native crashes.
  // https://docs.sentry.io/platforms/react-native/data-management/data-collected/
  Sentry.setUser({ ip_address: DISABLED_DIAGNOSTIC_IP });

  return true;
}
