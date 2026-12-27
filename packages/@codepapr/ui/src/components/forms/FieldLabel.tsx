import type { ReactNode } from 'react';

interface FieldLabelProps {
  children: ReactNode;
  htmlFor?: string;
  hint?: string;
  /** tight → mb-1.5 + tracking-[0.15em]（SearXNG 高级区样式） */
  tight?: boolean;
  className?: string;
}

export function FieldLabel({ children, htmlFor, hint, tight = false, className = '' }: FieldLabelProps) {
  return (
    <label
      htmlFor={htmlFor}
      className={`block text-xs font-semibold uppercase text-fg-muted ${
        tight ? 'mb-1.5 tracking-[0.15em]' : 'mb-2 tracking-[0.18em]'
      } ${className}`}
      title={hint}
    >
      {children}
    </label>
  );
}
