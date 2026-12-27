import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { errorMessage } from '@codepapr/common';
import { toast } from '../../store/toastStore';
import { CHARACTER_LIBRARY_CONFLICT } from '../../utils/characterStorage';
import { DangerConfirmDialog } from '../DangerConfirmDialog';
import type { VoiceFields } from './voiceFields';

interface Summary {
  totalBytes: number;
  orphanBytes: number;
  revision: number;
  storageState: string;
}
interface Result {
  deletedFiles: number;
  freedBytes: number;
  failedEntries: number;
}

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const unit = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = Number((bytes / (1024 ** unit)).toFixed(1));
  return `${value} ${['B', 'KB', 'MB', 'GB'][unit]}`;
}

/** Scoped to the current draft and library revision. Never delete using a
 * summary that belongs to a different character selection or a stale scan. */
export function VoiceStorage({ characterId, t }: { characterId: string; t: VoiceFields['t'] }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const region = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);

  const refresh = () => {
    // The opener disappears during a scan. Keep a stable focus target before
    // the nested dialog unmounts and its parent falls back to the active tab.
    const target = region.current;
    if (target && (document.activeElement === document.body || target.contains(document.activeElement))) {
      target.focus({ preventScroll: true });
    }
    restoreFocus.current = !!target && document.activeElement === target;
    setSummary(null);
    setFailed(false);
    setAttempt((i) => i + 1);
  };

  useEffect(() => {
    let active = true;
    void Promise.resolve()
      .then(async () => {
        if (!active) return;
        const result = await invoke<Summary>('tts_voice_storage_summary', { protectedCharacterIds: [characterId] });
        if (!active) return;
        if (!result?.storageState || !Number.isSafeInteger(result.revision)
          || !Number.isFinite(result.totalBytes) || !Number.isFinite(result.orphanBytes)) {
          setFailed(true);
          return;
        }
        setSummary(result);
      })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [characterId, attempt]);

  useLayoutEffect(() => {
    if (!restoreFocus.current || !(summary || failed)) return;
    restoreFocus.current = false;
    const target = region.current;
    if (target && document.activeElement === target) target.querySelector('button')?.focus();
  }, [summary, failed]);

  const clean = async () => {
    if (!summary || !confirm || busy) return;
    setBusy(true);
    try {
      const result = await invoke<Result>('tts_prune_voice_storage', {
        expectedRevision: summary.revision,
        expectedStorageState: summary.storageState,
        protectedCharacterIds: [characterId],
      });
      const freed = size(result.freedBytes);
      if (result.failedEntries || !result.deletedFiles) {
        toast.warning(t.voiceStoragePartial.replace('{{size}}', freed));
      } else {
        const message = result.deletedFiles === 1 ? t.voiceStorageCleanedOne : t.voiceStorageCleaned;
        toast.success(message.replace('{{count}}', String(result.deletedFiles)).replace('{{size}}', freed));
      }
    } catch (error) {
      const detail = errorMessage(error);
      const stale = detail.includes(CHARACTER_LIBRARY_CONFLICT) || detail.includes('voice-storage-changed');
      toast.error(stale ? t.voiceStorageChanged : `${t.voiceStorageCleanError} ${detail}`);
    } finally {
      setConfirm(false);
      setBusy(false);
      refresh();
    }
  };

  const description = summary && (summary.orphanBytes > 0
    ? t.voiceStorageDesc.replace('{{orphan}}', size(summary.orphanBytes))
    : t.voiceStorageNothing).replace('{{total}}', size(summary.totalBytes));
  const buttonClass = 'shrink-0 rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-fg-soft transition-colors hover:border-accent hover:text-fg';
  return (
    <div ref={region} tabIndex={-1} role="group" aria-label={t.voiceStorageTitle}
      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-base px-5 py-3">
      <div className="min-w-0 flex-1 basis-48">
        <div className="text-sm font-medium text-fg">{t.voiceStorageTitle}</div>
        <div role="status" className={`mt-0.5 text-xs ${failed ? 'text-danger' : 'text-fg-muted'}`}>
          {failed ? t.voiceStorageReadError : description ?? t.contextLoading}
        </div>
      </div>
      {failed && <button type="button" onClick={refresh} className={buttonClass}>{t.onboardingRetry}</button>}
      {summary && summary.orphanBytes > 0 && (
        <button type="button" onClick={() => setConfirm(true)} disabled={busy} className={buttonClass}>
          {t.voiceStorageClean}
        </button>
      )}
      {summary && confirm && (
        <DangerConfirmDialog
          title={t.voiceStorageClean}
          warning={t.voiceStorageCleanConfirm.replace('{{size}}', size(summary.orphanBytes))}
          confirmLabel={t.voiceStorageDelete} cancelLabel={t.cancel}
          executing={busy} executingLabel={t.voiceStorageDeleting}
          onConfirm={() => void clean()} onCancel={() => setConfirm(false)}
        />
      )}
    </div>
  );
}
