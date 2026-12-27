import { useEffect, useRef, useState } from 'react';
import { type mergePermissions, samePermissions } from '../papr/permissionEdits';
import type { PaprAppSettings } from '@codepapr/types';
import { loadAppPermissions, savePermissionDraft, usePermissionStore } from '../papr/permissionStore';

export function useAppPermissionDraft(visible: boolean) {
  const original = useRef<PaprAppSettings | null>(null);
  const [value, onChange] = useState<PaprAppSettings | null>(null);
  const [conflict, setConflict] = useState<ReturnType<typeof mergePermissions>>();
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    if (!visible || original.current) return;
    const request = new AbortController();
    setLoadError('');
    void loadAppPermissions(request.signal).then((settings) => {
      if (request.signal.aborted) return;
      original.current = settings;
      onChange(settings);
    }).catch((error) => {
      if (!request.signal.aborted) setLoadError(String(error));
    });
    return () => request.abort();
  }, [visible]);

  const changed = !samePermissions(value, original.current);

  const choose = (side: 'mine' | 'theirs') => {
    if (!conflict) return;
    onChange(conflict[side]);
    setConflict(undefined);
  };

  const save = async () => {
    if (!changed || !value || !original.current) return true;
    const result = await savePermissionDraft(original.current, value);
    const applied = result.saved ?? result.merge.latest;
    original.current = applied;
    onChange(result.merge?.mine ?? applied);
    setConflict(result.merge);
    usePermissionStore.getState().setAppSettings(applied);

    return !result.merge;
  };

  return { value, onChange, loadError, changed, save, conflict, choose };
}
