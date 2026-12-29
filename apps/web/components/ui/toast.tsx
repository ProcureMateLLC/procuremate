'use client';

import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import * as ToastPrimitive from '@radix-ui/react-toast';
import { CheckCircle2, AlertTriangle, XCircle, Info, X } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { Tooltip } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';

/*
 * Brand-aligned toast system, built on Radix Toast.
 *
 *   const toast = useToast();
 *   toast.success('Saved!');
 *   toast.error('Could not save', 'Please try again.');
 *   toast.warning('Camera offline', 'Last seen 2h ago.');
 *
 * The hook API is deliberately unchanged — 130+ call sites depend on
 * success/error/warning/info/show/dismiss, so the Radix rewrite happens entirely
 * behind this façade. Radix supplies what the hand-rolled viewport could not:
 * swipe-to-dismiss, hover/focus pausing of the auto-dismiss timer, correct
 * live-region semantics (assertive for errors, polite otherwise), and F8 to jump
 * focus into the toast stack.
 *
 * Wrapped via <ToastProvider> in components/shared/providers.tsx. Toasts
 * auto-dismiss after 5 s by default; pass `duration: 0` to keep one open until
 * the user closes it.
 */

type ToastVariant = 'success' | 'error' | 'warning' | 'info' | 'loading';

/** Optional action button, e.g. an Undo affordance. */
interface ToastAction {
  label: string;
  onClick: () => void;
  /** Screen-reader description of the alternative to the toast, per Radix. */
  altText?: string;
}

interface Toast {
  id: string;
  variant: ToastVariant;
  title: string;
  description?: string;
  action?: ToastAction;
  duration: number;
}

type ShowOptions = Omit<Toast, 'id' | 'duration'> & { duration?: number };

interface ToastContextValue {
  toasts: Toast[];
  show(opts: ShowOptions): string;
  dismiss(id: string): void;
  success(title: string, description?: string): string;
  error(title: string, description?: string): string;
  warning(title: string, description?: string): string;
  info(title: string, description?: string): string;
  /**
   * Drive one toast through an async task: shows a loading toast, then swaps it
   * for the success or error result. Returns the task's own promise so callers
   * can still await the underlying work.
   */
  promise<T>(
    task: Promise<T>,
    messages: {
      loading: string;
      success: string | ((value: T) => string);
      error: string | ((err: unknown) => string);
    },
  ): Promise<T>;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const DEFAULT_DURATION_MS = 5_000;
/** Errors linger — they usually carry something the user must act on. */
const ERROR_DURATION_MS = 8_000;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const show = useCallback<ToastContextValue['show']>(({ duration, ...t }) => {
    const id = crypto.randomUUID();
    // Radix owns the countdown (and pauses it on hover/focus), so no setTimeout
    // here — the old manual timer kept running while the user was reading.
    setToasts((prev) => [...prev, { id, duration: duration ?? DEFAULT_DURATION_MS, ...t }]);
    return id;
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({
      toasts,
      show,
      dismiss,
      success: (title, description) => show({ variant: 'success', title, description }),
      error: (title, description) =>
        show({ variant: 'error', title, description, duration: ERROR_DURATION_MS }),
      warning: (title, description) => show({ variant: 'warning', title, description }),
      info: (title, description) => show({ variant: 'info', title, description }),
      promise: async (task, messages) => {
        // duration 0 — the loading toast stays until the task settles.
        const id = show({ variant: 'loading', title: messages.loading, duration: 0 });
        // Dismiss-then-show rather than mutating the loading toast in place, for
        // two reasons. (1) The loading toast is dismissible (X, swipe, Escape);
        // an in-place update matches nothing once it is gone, so a failure would
        // vanish and the user would assume the task succeeded. (2) Radix
        // computes a toast's announcement once per DOM node and retires the live
        // region after ~1s, so a screen-reader user would hear "Saving…" and
        // never be told it failed. A fresh toast announces properly either way.
        const settle = (variant: ToastVariant, title: string, duration: number) => {
          dismiss(id);
          show({ variant, title, duration });
        };
        try {
          const result = await task;
          settle(
            'success',
            typeof messages.success === 'function' ? messages.success(result) : messages.success,
            DEFAULT_DURATION_MS,
          );
          return result;
        } catch (err) {
          settle(
            'error',
            typeof messages.error === 'function' ? messages.error(err) : messages.error,
            ERROR_DURATION_MS,
          );
          throw err;
        }
      },
    }),
    [toasts, show, dismiss],
  );

  return (
    <ToastContext.Provider value={value}>
      {/* swipeDirection right matches the bottom-right viewport: the toast
          leaves the way it came in. */}
      <ToastPrimitive.Provider swipeDirection="right" duration={DEFAULT_DURATION_MS}>
        {children}
        {toasts.map((t) => (
          <ToastCard key={t.id} toast={t} onDismiss={() => dismiss(t.id)} />
        ))}
        <ToastPrimitive.Viewport className="pointer-events-none fixed bottom-4 right-4 z-[100] m-0 flex w-full max-w-sm list-none flex-col gap-2 p-0 outline-none" />
      </ToastPrimitive.Provider>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used inside <ToastProvider>');
  }
  return ctx;
}

function ToastCard({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const Icon = ICON[toast.variant];
  return (
    <ToastPrimitive.Root
      // Errors interrupt; everything else waits its turn.
      type={toast.variant === 'error' ? 'foreground' : 'background'}
      duration={toast.duration === 0 ? Infinity : toast.duration}
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
      className={cn(
        'pointer-events-auto flex items-start gap-3 rounded-lg border bg-card p-4 text-card-foreground shadow-md',
        'data-[state=open]:animate-in data-[state=open]:slide-in-from-right-full',
        'data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
        'data-[swipe=move]:translate-x-[var(--radix-toast-swipe-move-x)] data-[swipe=move]:transition-none',
        'data-[swipe=cancel]:translate-x-0 data-[swipe=end]:animate-out data-[swipe=end]:fade-out-0',
        VARIANT_CLASSES[toast.variant],
      )}
    >
      {toast.variant === 'loading' ? (
        <Spinner size="md" label="" className="mt-0.5" />
      ) : (
        <Icon className={cn('mt-0.5 h-5 w-5 shrink-0', ICON_CLASSES[toast.variant])} />
      )}
      <div className="min-w-0 flex-1">
        <ToastPrimitive.Title className="text-body-sm font-semibold text-card-foreground">
          {toast.title}
        </ToastPrimitive.Title>
        {toast.description && (
          <ToastPrimitive.Description className="mt-0.5 text-body-sm text-muted-foreground">
            {toast.description}
          </ToastPrimitive.Description>
        )}
      </div>
      {toast.action && (
        <ToastPrimitive.Action
          altText={toast.action.altText ?? toast.action.label}
          onClick={toast.action.onClick}
          // The card's own text color: navy in light, near-white in dark. A fixed
          // `text-navy` left Undo at about 1.2:1 on the dark card.
          className="shrink-0 rounded-md px-2.5 py-1 text-body-sm font-semibold text-card-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current"
        >
          {toast.action.label}
        </ToastPrimitive.Action>
      )}
      <Tooltip label="Dismiss notification">
        <ToastPrimitive.Close
          className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          aria-label="Dismiss notification"
        >
          <X className="h-4 w-4" />
        </ToastPrimitive.Close>
      </Tooltip>
    </ToastPrimitive.Root>
  );
}

const ICON: Record<ToastVariant, typeof CheckCircle2> = {
  success: CheckCircle2,
  error: XCircle,
  warning: AlertTriangle,
  info: Info,
  loading: Info,
};

const VARIANT_CLASSES: Record<ToastVariant, string> = {
  success: 'border-l-4 border-l-success border-border',
  error: 'border-l-4 border-l-danger border-border',
  warning: 'border-l-4 border-l-warning border-border',
  info: 'border-l-4 border-l-aqua border-border',
  loading: 'border-l-4 border-l-aqua border-border',
};

const ICON_CLASSES: Record<ToastVariant, string> = {
  success: 'text-success',
  error: 'text-danger',
  warning: 'text-warning',
  info: 'text-card-foreground',
  loading: 'text-card-foreground',
};
