'use client';

import { useId, useState, type ReactNode } from 'react';
import { Eye, EyeOff, type LucideIcon } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils/cn';

interface AuthFieldProps {
  label: string;
  /** Optional element rendered on the label's right (e.g. "Forgot?" link). */
  labelAccessory?: ReactNode;
  /** Leading icon drawn inside the input. */
  icon: LucideIcon;
  type?: 'email' | 'password' | 'text';
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  required?: boolean;
  minLength?: number;
  placeholder?: string;
}

/**
 * A polished labeled input for the auth screens: an uppercase micro-label with
 * optional right-aligned accessory, a leading brand icon, and — for password
 * fields — an inline show/hide toggle. Built on the shared Input/Label so it
 * inherits the brand focus ring and sizing.
 */
export function AuthField({
  label,
  labelAccessory,
  icon: Icon,
  type = 'text',
  value,
  onChange,
  autoComplete,
  required,
  minLength,
  placeholder,
}: AuthFieldProps) {
  const id = useId();
  const [revealed, setRevealed] = useState(false);
  const isPassword = type === 'password';
  const resolvedType = isPassword && revealed ? 'text' : type;

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        {/* Sentence case, not the shared Label's uppercase + wide tracking: at
            caption size that treatment shouts, and competes with the value the
            user is actually reading back. The label should recede once filled. */}
        <Label
          htmlFor={id}
          className="text-body-sm font-medium normal-case tracking-normal text-navy-60"
        >
          {label}
        </Label>
        {labelAccessory}
      </div>
      {/* `group` drives the focus signature below: aqua carries the ring (a large
          shape, where a pale tint reads fine) and navy carries the icon (a small
          shape that needs real contrast). Splitting them this way keeps the
          brand accent visible without putting aqua on white at 1.4:1. */}
      <div className="group relative">
        <Icon
          aria-hidden="true"
          className="pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-navy-40 transition-colors duration-150 group-focus-within:text-navy"
        />
        <Input
          id={id}
          type={resolvedType}
          autoComplete={autoComplete}
          required={required}
          minLength={minLength}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={cn(
            'h-12 pl-11 shadow-sm transition-shadow duration-150 focus-visible:shadow-aqua',
            isPassword && 'pr-11',
          )}
        />
        {isPassword && (
          <Tooltip label={revealed ? 'Hide password' : 'Show password'}>
            <button
              type="button"
              onClick={() => setRevealed((v) => !v)}
              aria-label={revealed ? 'Hide password' : 'Show password'}
              className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-md text-navy-40 transition-colors hover:text-navy focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-aqua/40"
            >
              {revealed ? (
                <EyeOff className="h-[18px] w-[18px]" />
              ) : (
                <Eye className="h-[18px] w-[18px]" />
              )}
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
