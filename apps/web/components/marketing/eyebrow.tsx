/**
 * Small uppercase tracking-wide section label that sits above marketing
 * headlines. The spec called for aqua, but aqua on white at this size is ~1.4:1
 * contrast, so every marketing page renders it in navy.
 */
export function Eyebrow({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-tiny font-semibold uppercase tracking-[0.2em] text-navy-70">{children}</p>
  );
}
