'use client';

import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, X } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';

/*
 * Brand-aligned imperative confirm dialog. Replaces window.confirm().
 *
 *   const confirm = useConfirm();
 *   const ok = await confirm({
 *     title: 'Delete 12 items?',
 *     description: 'This cannot be undone.',
 *     confirmLabel: 'Delete',
 *     destructive: true,
 *   });
 *   if (!ok) return;
 *
 * Wrapped via <ConfirmDialogProvider> in components/shared/providers.tsx.
 */

interface ConfirmOpts {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

type ConfirmFn = (opts: ConfirmOpts) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

export function ConfirmDialogProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [opts, setOpts] = useState<ConfirmOpts | null>(null);
  const resolverRef = useRef<((value: boolean) => void) | null>(null);

  const confirm = useCallback<ConfirmFn>((next) => {
    setOpts(next);
    setOpen(true);
    return new Promise<boolean>((resolve) => {
      resolverRef.current = resolve;
    });
  }, []);

  const finish = useCallback((value: boolean) => {
    resolverRef.current?.(value);
    resolverRef.current = null;
    setOpen(false);
  }, []);

  const memo = useMemo(() => confirm, [confirm]);

  return (
    <ConfirmContext.Provider value={memo}>
      {children}

      <Dialog.Root open={open} onOpenChange={(o) => !o && finish(false)}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[80] bg-navy/40 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
          <Dialog.Content
            className={cn(
              'fixed left-1/2 top-1/2 z-[90] w-[90vw] max-w-md -translate-x-1/2 -translate-y-1/2',
              'max-h-[90dvh] overflow-y-auto',
              'rounded-xl border border-border bg-card text-card-foreground shadow-lg',
              'data-[state=open]:animate-in data-[state=closed]:animate-out',
              'data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
              'data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
            )}
          >
            <div className="flex items-start gap-4 p-6">
              <div
                className={cn(
                  'flex h-10 w-10 shrink-0 items-center justify-center rounded-md',
                  opts?.destructive
                    ? 'bg-destructive/10 text-destructive'
                    : 'bg-aqua-soft text-navy',
                )}
                aria-hidden="true"
              >
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <Dialog.Title className="text-h4 font-bold text-card-foreground">
                  {opts?.title}
                </Dialog.Title>
                {opts?.description && (
                  <Dialog.Description className="mt-2 text-body-sm text-muted-foreground">
                    {opts.description}
                  </Dialog.Description>
                )}
              </div>
              <Tooltip label="Close">
                <Dialog.Close
                  className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                  aria-label="Close"
                >
                  <X className="h-4 w-4" />
                </Dialog.Close>
              </Tooltip>
            </div>
            <div className="flex justify-end gap-2 border-t border-border bg-aqua-soft/30 p-4">
              <Button variant="secondary" onClick={() => finish(false)}>
                {opts?.cancelLabel ?? 'Cancel'}
              </Button>
              <Button
                variant={opts?.destructive ? 'destructive' : 'default'}
                onClick={() => finish(true)}
                autoFocus
              >
                {opts?.confirmLabel ?? 'Confirm'}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error('useConfirm must be used inside <ConfirmDialogProvider>');
  return ctx;
}
