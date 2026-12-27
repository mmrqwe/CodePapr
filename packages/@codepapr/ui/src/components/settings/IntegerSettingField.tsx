import { useState } from 'react';
import { TextField } from '../forms';

interface Props {
  label: string;
  value: number;
  min: number;
  max?: number;
  title?: string;
  hint?: string;
  change: (value: number) => void;
}

/** Keep an incomplete edit local and restore the last valid number on blur. */
export function IntegerSettingField({ label, value, min, max, title, hint, change }: Props) {
  const [editing, setEditing] = useState<string>();
  return (
    <TextField label={label} type="number" min={min} max={max} step={1}
      title={title ?? label} hint={hint} value={editing ?? value}
      onChange={event => {
        const { value: input, valueAsNumber: n } = event.currentTarget;
        setEditing(input);
        if (Number.isFinite(n)) change(Math.min(max ?? Number.MAX_SAFE_INTEGER, Math.max(min, Math.trunc(n))));
      }}
      onBlur={() => setEditing(undefined)}
    />
  );
}
