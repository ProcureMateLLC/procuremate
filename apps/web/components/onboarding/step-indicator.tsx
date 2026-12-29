interface Step {
  key: string;
  label: string;
}

interface Props {
  current: number;
  steps: Step[];
}

/**
 * Horizontal step progress bar with dots, connecting fill, and labels.
 * Active dot has an aqua glow; completed dots show a checkmark.
 */
export function StepIndicator({ current, steps }: Props) {
  const total = steps.length;
  const progressPct = total > 1 ? ((current - 1) / (total - 1)) * 100 : 0;

  return (
    <div className="relative">
      <div className="relative flex items-center justify-between">
        <div
          aria-hidden
          className="absolute left-0 right-0 top-[11px] -z-10 h-[2px] rounded-full bg-navy-10"
        />
        <div
          aria-hidden
          className="absolute left-0 top-[11px] -z-10 h-[2px] rounded-full bg-aqua transition-[width] duration-500 ease-out"
          style={{ width: `${progressPct}%` }}
        />

        {steps.map((s, i) => {
          const idx = i + 1;
          const status = idx < current ? 'done' : idx === current ? 'active' : 'pending';
          return (
            <div key={s.key} className="flex flex-col items-center gap-2">
              <div
                aria-current={status === 'active' ? 'step' : undefined}
                className={
                  'flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-bold transition-all duration-300 ' +
                  (status === 'done'
                    ? 'bg-aqua text-navy ring-4 ring-aqua/40'
                    : status === 'active'
                      ? 'scale-110 bg-navy text-aqua shadow-aqua ring-4 ring-aqua/30'
                      : 'bg-white text-navy-50 ring-2 ring-navy-10')
                }
              >
                {status === 'done' ? <CheckIcon /> : idx}
              </div>
              <span
                className={
                  'hidden whitespace-nowrap text-tiny font-semibold transition-colors sm:block ' +
                  (status === 'pending' ? 'text-navy-50' : 'text-navy')
                }
              >
                {s.label}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CheckIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}
