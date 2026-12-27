import { useLayoutEffect, type ReactNode } from 'react';
import { useSettingsDialog } from './settings/useSettingsDialog';

interface DangerConfirmDialogProps {
  title: string;
  warning: string;
  confirmLabel: string;
  cancelLabel: string;
  confirmDisabled?: boolean;
  executing?: boolean;
  executingLabel?: string;
  /** 可选附加内容（如 D-14「保留数据」复选框），渲染在 warning 与按钮之间。 */
  children?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}

/** In-app confirm for irreversible actions. Native `window.confirm` is unreliable in the Tauri webview. */
export function DangerConfirmDialog({
  title,
  warning,
  confirmLabel,
  cancelLabel,
  confirmDisabled,
  executing = false,
  executingLabel,
  children,
  onConfirm,
  onCancel,
}: DangerConfirmDialogProps) {
  const { titleId, dialogProps } = useSettingsDialog(() => { if (!executing) onCancel(); });
  const { ref } = dialogProps;
  useLayoutEffect(() => {
    if (executing) ref.current?.focus({ preventScroll: true });
  }, [executing, ref]);
  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-overlay"
      onClick={executing ? undefined : onCancel}
    >
      <div
        {...dialogProps}
        aria-busy={executing}
        aria-describedby={titleId + '-warning'}
        className="mx-4 max-h-[90vh] w-full max-w-md overflow-y-auto break-words rounded-2xl border border-line bg-base p-6 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={titleId} className="mb-2 text-sm font-semibold text-fg">
          {title}
        </h2>
        <p id={titleId + '-warning'} className="mb-5 text-xs leading-relaxed text-fg-muted">{warning}</p>
        {children && <div className="mb-5">{children}</div>}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={executing}
            className="rounded-lg border border-line px-4 py-2 text-xs text-fg-muted transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            data-action="confirm-delete"
            onClick={onConfirm}
            disabled={executing || confirmDisabled}
            className="rounded-lg border border-danger-bg bg-danger px-4 py-2 text-xs font-medium text-on-danger transition-shadow hover:shadow-md disabled:cursor-not-allowed disabled:opacity-50"
          >
            {executing ? executingLabel || confirmLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
