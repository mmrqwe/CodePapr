import { useState, type ReactNode } from 'react';
import { DangerConfirmDialog } from '../DangerConfirmDialog';
import type { Translation } from './types';

interface Props {
  title: string;
  warning: string;
  disabled?: boolean;
  className: string;
  t: Translation;
  confirmLabel?: string;
  children?: ReactNode;
  onApply: () => void;
}

/** Empty warnings are for harmless resets. Confirmations only edit the local draft. */
export function SettingsConfirmButton({ title, warning, disabled, className, t, confirmLabel, children, onApply }: Props) {
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <button type="button" className={className} title={title} aria-label={title} disabled={disabled}
        onClick={() => warning ? setConfirm(true) : onApply()}>
        {children ?? title}
      </button>
      {confirm && warning && !disabled && (
        <DangerConfirmDialog title={title} warning={warning} confirmLabel={confirmLabel ?? t.settingsResetConfirm}
          cancelLabel={t.cancel} onCancel={() => setConfirm(false)}
          onConfirm={() => { setConfirm(false); onApply(); }}
        />
      )}
    </>
  );
}
