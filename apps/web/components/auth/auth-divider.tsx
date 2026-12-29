/** Thin "or" rule used between the primary CTA and the OAuth option. */
export function AuthDivider() {
  return (
    <div className="flex items-center gap-3" role="separator" aria-label="or">
      <span className="h-px flex-1 bg-navy-10" />
      <span className="text-tiny font-medium uppercase tracking-widest text-navy-40">or</span>
      <span className="h-px flex-1 bg-navy-10" />
    </div>
  );
}
