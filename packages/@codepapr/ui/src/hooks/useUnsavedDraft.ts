import { useLayoutEffect } from 'react';

// Only mounted editors can lose their local state on quit. Check them lazily
// after pending saves finish, without collecting their contents or writing them.
const editors = new Set<() => boolean>();

export function useUnsavedDraft(dirty: boolean | (() => boolean)) {
  useLayoutEffect(() => {
    if (!dirty) return;
    // Each mount owns a distinct registration even when two panels share a draft.
    const check = () => typeof dirty === 'function' ? dirty() : dirty;
    editors.add(check);
    return () => { editors.delete(check); };
  }, [dirty]);
}

export function hasUnsavedDrafts(): boolean {
  for (const check of editors) if (check()) return true;
  return false;
}
