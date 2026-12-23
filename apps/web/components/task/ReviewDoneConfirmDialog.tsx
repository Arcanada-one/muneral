'use client';

import { useRef } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n/useI18n';

interface ReviewDoneConfirmDialogProps {
  open: boolean;
  taskId: string;
  taskTitle: string;
  executionEpoch?: number | null;
  pending?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  getReturnFocusTarget?: () => HTMLElement | null;
}

export function ReviewDoneConfirmDialog({
  open,
  taskId,
  taskTitle,
  executionEpoch,
  pending = false,
  onCancel,
  onConfirm,
  getReturnFocusTarget,
}: ReviewDoneConfirmDialogProps) {
  const { t, dateLocale } = useI18n();
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  const formattedEpoch =
    typeof executionEpoch === 'number' && Number.isFinite(executionEpoch)
      ? new Intl.NumberFormat(dateLocale).format(executionEpoch)
      : null;

  return (
    <DialogPrimitive.Root
      open={open}
      modal
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !pending) {
          onCancel();
        }
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[1300] bg-black/50" />
        <DialogPrimitive.Content
          tabIndex={0}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelBtnRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            const target = getReturnFocusTarget?.();
            if (target && target.isConnected) {
              event.preventDefault();
              target.focus();
            }
          }}
          onEscapeKeyDown={(event) => {
            if (pending) {
              event.preventDefault();
            }
          }}
          onPointerDownOutside={(event) => {
            if (pending) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (pending) {
              event.preventDefault();
            }
          }}
          className="mn-dialog fixed left-[50%] top-[50%] z-[1300] w-[calc(100%-2rem)] max-w-md max-h-[calc(100dvh-2rem)] translate-x-[-50%] translate-y-[-50%] overflow-y-auto rounded-xl border bg-popover p-6 text-popover-foreground shadow-xl"
        >
          <div className="flex items-start gap-3">
            <ShieldCheck
              className="mt-0.5 h-5 w-5 flex-shrink-0 text-[var(--arcanada-status-info-fg)]"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1 space-y-2">
              <DialogPrimitive.Title className="text-base font-semibold leading-snug">
                {t('Confirm review acceptance')}
              </DialogPrimitive.Title>
              <p className="text-sm font-medium break-words">{taskTitle}</p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <code className="mn-tabular rounded border border-border bg-background px-1.5 py-0.5 font-mono">
                  {taskId.slice(0, 8)}
                </code>
                {formattedEpoch !== null && (
                  <span className="mn-tabular rounded border border-border bg-background px-1.5 py-0.5">
                    {t('Epoch #{epoch}', { epoch: formattedEpoch })}
                  </span>
                )}
              </div>
              <DialogPrimitive.Description className="text-sm text-muted-foreground">
                {t(
                  'Confirm that someone other than the author has checked this work. The server does not check this.',
                )}
              </DialogPrimitive.Description>
            </div>
          </div>

          <div className="mt-6 flex flex-wrap justify-end gap-2">
            <Button
              ref={cancelBtnRef}
              type="button"
              variant="outline"
              onClick={onCancel}
              disabled={pending}
              className="mn-btn min-h-[44px]"
            >
              {t('Cancel')}
            </Button>
            <Button
              type="button"
              onClick={onConfirm}
              disabled={pending}
              className="mn-btn mn-btn-primary min-h-[44px]"
            >
              {t('Approve & mark Done')}
            </Button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
