'use client';

import { PmSelect } from '@/components/ui/pm-select';

/**
 * Labelled compact dropdown used by both timeline filter bars (Changes and Audit)
 * so the two tabs keep the same filter row. Server-driven: the caller pushes a new
 * querystring on change.
 */
export function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { id: string; label: string }[];
}) {
  return (
    <label
      style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}
      aria-label={`Filter by ${label.toLowerCase()}`}
    >
      <span style={{ color: 'var(--pm-ink-3)', fontWeight: 600 }}>{label}</span>
      <PmSelect
        value={value}
        options={options.map((o) => ({ value: o.id, label: o.label }))}
        onChange={onChange}
        ariaLabel={`Filter by ${label.toLowerCase()}`}
      />
    </label>
  );
}
