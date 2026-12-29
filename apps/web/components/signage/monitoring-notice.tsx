import type { MonitoringNotice } from '@/lib/signage/notice';

/**
 * Visual poster for the monitoring notice. Presentational only — the content
 * comes from the pure `buildMonitoringNotice` builder, so the camera-journey
 * preview, the /notice print page, and any other surface render the same thing.
 *
 * `compact` trims the padding/type for the camera-journey preview
 * (`monitoring-notice-step.tsx`); the default sizing is tuned for a printed wall
 * poster.
 */
export function MonitoringNoticePoster({
  notice,
  compact = false,
}: {
  notice: MonitoringNotice;
  compact?: boolean;
}) {
  return (
    <div
      className={`mx-auto w-full rounded-xl border-2 border-navy bg-white text-center ${
        compact ? 'max-w-md p-6' : 'max-w-2xl p-12'
      }`}
    >
      <p
        className={`font-bold uppercase tracking-[0.2em] text-navy ${
          compact ? 'text-body-sm' : 'text-h3'
        }`}
      >
        {notice.heading}
      </p>
      <div className={`mx-auto bg-aqua ${compact ? 'my-4 h-0.5 w-16' : 'my-8 h-1 w-24'}`} />
      <p
        className={`mx-auto font-medium leading-snug text-navy ${
          compact ? 'max-w-sm text-h4' : 'max-w-xl text-h2'
        }`}
      >
        {notice.statement}
      </p>
      {(notice.facilityLine !== null || notice.footer !== null) && (
        <div className={`text-navy-60 ${compact ? 'mt-5 text-tiny' : 'mt-10 text-body-sm'}`}>
          {notice.facilityLine && <p className="font-semibold text-navy">{notice.facilityLine}</p>}
          {notice.footer && <p className="mt-1">{notice.footer}</p>}
        </div>
      )}
    </div>
  );
}
