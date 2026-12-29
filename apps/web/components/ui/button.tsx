import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils/cn';
import { Spinner, type SpinnerTone } from '@/components/ui/spinner';

/*
 * Brand-aligned button variants.
 *  default     — Aqua bg, Navy text (matches "Start a Free Trial" CTA from the
 *                brand guideline website example)
 *  secondary   — White bg, Navy border + text, light aqua tint on hover
 *  outline     — Transparent bg with default border, Navy text
 *  ghost       — Transparent bg, Navy text, accent hover
 *  link        — Navy text with aqua underline on hover
 *  destructive — Red on white border (used sparingly per spec)
 */
const buttonVariants = cva(
  'inline-flex items-center justify-center whitespace-nowrap rounded-md text-body-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 active:scale-[0.98] motion-reduce:active:scale-100',
  {
    variants: {
      variant: {
        default: 'bg-aqua text-navy hover:bg-aqua-hover hover:shadow-aqua',
        secondary:
          'border border-border bg-card text-card-foreground hover:bg-accent hover:text-accent-foreground',
        outline:
          'border border-input bg-background text-foreground hover:bg-accent hover:text-accent-foreground',
        ghost: 'text-foreground hover:bg-accent hover:text-accent-foreground',
        link: 'text-foreground underline-offset-4 hover:underline decoration-aqua decoration-2',
        destructive:
          'border border-destructive/30 bg-card text-destructive hover:bg-destructive/10',
      },
      size: {
        default: 'h-10 px-5 py-2',
        sm: 'h-9 rounded-md px-3 text-body-sm',
        lg: 'h-11 rounded-md px-7 text-body',
        icon: 'h-10 w-10',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

/*
 * Spinner contrast per variant. `default` is the only filled (aqua) variant, so
 * it needs a currentColor ring; the rest sit on white/transparent. Declared as
 * an exhaustive Record so adding a filled variant fails to compile until its
 * tone is chosen, rather than silently rendering an invisible spinner.
 */
const SPINNER_TONE: Record<
  NonNullable<VariantProps<typeof buttonVariants>['variant']>,
  SpinnerTone
> = {
  default: 'oncolor',
  secondary: 'aqua',
  outline: 'aqua',
  ghost: 'aqua',
  link: 'aqua',
  destructive: 'aqua',
};

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /**
   * Shows a spinner, marks the control busy, and cancels the click's default
   * action so a second click cannot re-submit the form.
   *
   * It does NOT set the DOM `disabled` attribute — that would move focus off the
   * button mid-action. `aria-disabled` is advisory only, so this guards the
   * pointer path alone: pressing Enter inside a text field still submits the
   * form natively. Handlers that must not run twice need their own
   * `if (loading) return;` guard.
   */
  loading?: boolean;
  /** Announced while `loading`. Defaults to 'Working'. */
  loadingLabel?: string;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant,
      size,
      asChild = false,
      loading = false,
      loadingLabel,
      children,
      ...props
    },
    ref,
  ) => {
    const Comp = asChild ? Slot : 'button';
    // `asChild` renders someone else's element (usually a Link) and Slot accepts
    // exactly one child, so the spinner is only injected for real buttons.
    if (asChild) {
      return (
        <Comp className={cn(buttonVariants({ variant, size }), className)} ref={ref} {...props}>
          {children}
        </Comp>
      );
    }
    return (
      <Comp
        className={cn(buttonVariants({ variant, size }), className)}
        ref={ref}
        // Keep the button focusable while working — `disabled` would rip focus
        // out of it mid-action and drop the user back at the top of the page.
        aria-disabled={loading || props.disabled ? true : undefined}
        aria-busy={loading ? true : undefined}
        {...props}
        disabled={props.disabled}
        // preventDefault, not just dropping onClick: a non-disabled
        // type="submit" button still submits its form on click, so clearing the
        // handler alone let a second click fire another request. Cancelling the
        // click's default action stops the submit while keeping the button
        // focusable, which `disabled` would not.
        onClick={
          loading
            ? (e) => {
                e.preventDefault();
              }
            : props.onClick
        }
      >
        {loading && (
          <Spinner
            size="sm"
            // Keyed on the RESOLVED variant: `variant` is undefined when the
            // caller omits it, and cva fills in `default` internally — so
            // comparing the raw prop rendered an aqua ring on the aqua fill.
            tone={SPINNER_TONE[variant ?? 'default']}
            label={loadingLabel ?? 'Working'}
            className="mr-2"
          />
        )}
        {children}
      </Comp>
    );
  },
);
Button.displayName = 'Button';
