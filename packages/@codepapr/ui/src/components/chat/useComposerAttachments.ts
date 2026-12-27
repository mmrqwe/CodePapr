import {
  useCallback, useEffect, type ChangeEvent, type ClipboardEvent, type DragEvent,
} from 'react';
import { useAgentStore, type TextFileAttachment } from '../../store/agentStore';
import { toast } from '../../store/toastStore';
import type { getTranslation } from '../../utils/i18n';
import { attachmentScope, scheduleImport, useAttachmentQueue } from './attachmentQueue';
import { decodeAttachmentText } from './textAttachment';
import type { useSessionDraft } from './useSessionDraft';
import {
  collectDataTransferFiles, formatBytesAsMbLabel, looksLikeBinaryText,
  MAX_IMAGE_BYTES, MAX_PENDING_FILES, MAX_PENDING_IMAGES, MAX_TEXT_FILE_BYTES,
  partitionIncomingFiles, readFileAsImagePreview,
} from './utils';

type Copy = ReturnType<typeof getTranslation>;
type Draft = ReturnType<typeof useSessionDraft>;

function summarize(names: string[]) {
  const preview = names.slice(0, 5).map((name) =>
    name.replace(/[\r\n\t]/g, ' ').replace(/^(.{100}).+$/u, '$1…'));
  if (names.length > preview.length) preview.push('… +' + (names.length - preview.length));
  return preview.join('\n');
}

/** Only the newest valid files survive the cap. Work backwards in small
 *  batches, reading an older file only if a later one failed. */
async function readNewest<T>(
  signal: AbortSignal, files: File[], limit: number, maxBytes: number, read: (file: File, signal: AbortSignal) => Promise<T | null>,
) {
  const oversized: string[] = [];
  const failed: string[] = [];
  const valid: T[] = [];
  const candidates = files.filter((file) => {
    if (file.size <= maxBytes) return true;
    oversized.push(`${file.name} (${(file.size / 1024).toFixed(0)}KB)`);
    return false;
  });
  let remaining = candidates.length;
  while (!signal.aborted && remaining && valid.length < limit) {
    const start = Math.max(0, remaining - Math.min(4, limit - valid.length));
    const batch = candidates.slice(start, remaining);
    const values = await Promise.all(batch.map((file) => read(file, signal).catch(() => null)));
    for (let i = values.length - 1; i >= 0; i--) {
      const value = values[i];
      if (value === null) failed.push(batch[i].name);
      else valid.unshift(value);
    }
    remaining = start;
  }
  return { valid, failed: failed.reverse(), dropped: remaining, oversized };
}

async function readTextFile(file: File, signal: AbortSignal): Promise<TextFileAttachment | null> {
  const bytes = await file.arrayBuffer();
  if (signal.aborted) return null;
  const content = decodeAttachmentText(new Uint8Array(bytes));
  if (content === null || looksLikeBinaryText(content)) return null;
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${file.name}`,
    name: file.name, content, size: file.size,
  };
}

function warn(t: Copy, oversized: string[], max: number, dropped: number, limit: number) {
  if (oversized.length) {
    toast.error(t.toastAttachmentTooLarge
      .replace('{max}', formatBytesAsMbLabel(max))
      .replace('{names}', () => summarize(oversized)));
  }
  if (dropped) {
    toast.warning(t.toastAttachmentLimitExceeded.replace('{max}', String(limit)).replace('{dropped}', String(dropped)));
  }
}

async function importFiles(
  signal: AbortSignal, files: File[], t: Copy, updateDraft: Draft['updateDraft'], session: string,
  isCurrent: () => boolean,
) {
  const { images, textFiles, unsupportedImages, binaries } = partitionIncomingFiles(files);
  const [pictures, documents] = await Promise.all([
    readNewest(signal, images, MAX_PENDING_IMAGES, MAX_IMAGE_BYTES, readFileAsImagePreview),
    readNewest(signal, textFiles, MAX_PENDING_FILES, MAX_TEXT_FILE_BYTES, readTextFile),
  ]);

  if (signal.aborted) return;
  const previous = useAgentStore.getState()._sessionInputState[session];
  const previousImages = previous?.images.length ?? 0;
  const previousFiles = previous?.files.length ?? 0;
  if (pictures.valid.length || documents.valid.length) {
    updateDraft((draft) => ({
      ...draft,
      images: [...draft.images, ...pictures.valid].slice(-MAX_PENDING_IMAGES),
      files: [...draft.files, ...documents.valid].slice(-MAX_PENDING_FILES),
    }));
  }
  if (!isCurrent()) return;
  const skipped = unsupportedImages.length + pictures.failed.length;
  if (skipped) toast.warning(t.toastAttachmentImageSkipped.replace('{count}', String(skipped)));
  const unreadable = [...binaries, ...documents.failed];
  if (unreadable.length) toast.warning(t.toastAttachmentBinarySkipped.replace('{names}', () => summarize(unreadable)));
  const imageOverflow = Math.max(0, previousImages + pictures.valid.length - MAX_PENDING_IMAGES);
  const textOverflow = Math.max(0, previousFiles + documents.valid.length - MAX_PENDING_FILES);
  warn(t, pictures.oversized, MAX_IMAGE_BYTES, pictures.dropped + imageOverflow, MAX_PENDING_IMAGES);
  warn(t, documents.oversized, MAX_TEXT_FILE_BYTES, documents.dropped + textOverflow, MAX_PENDING_FILES);
}

function hasFiles(event: { dataTransfer: DataTransfer | null }) {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

export function useComposerAttachments(
  { scope, claimOwner }: Draft,
  t: Copy,
) {
  const queue = useAttachmentQueue(scope);
  const add = useCallback((incoming: File[]) => {
    if (!incoming.length) return;
    const owner = claimOwner();
    if (!owner) return;
    const { session, updateDraft } = owner;
    const isCurrent = () => {
      const state = useAgentStore.getState();
      return state.activeSessionId === session;
    };
    scheduleImport(owner.scope, {
      isValid: (state) => attachmentScope(session, state) === owner.scope
        && (state.activeSessionId === session || state.sessions.some(({ id }) => id === session)),
      read: (signal) => importFiles(signal, incoming, t, updateDraft, session, isCurrent),
      onError: (error) => {
        if (isCurrent()) toast.error(error == null ? t.attachmentTimedOut : String(error));
      },
    });
  }, [claimOwner, t]);

  const onPaste = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    const incoming = collectDataTransferFiles(event.clipboardData);
    if (!incoming.length) return;
    event.preventDefault();
    add(incoming);
  }, [add]);

  const onDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    add(collectDataTransferFiles(event.dataTransfer));
  };

  const onSelect = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    add(Array.from(input.files ?? []));
    input.value = '';
  };

  useEffect(() => {
    const preventNavigation = (event: globalThis.DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    };
    window.addEventListener('dragover', preventNavigation);
    window.addEventListener('drop', preventNavigation);
    return () => {
      window.removeEventListener('dragover', preventNavigation);
      window.removeEventListener('drop', preventNavigation);
    };
  }, []);

  return { ...queue, onPaste, onDragOver, onDrop, onSelect };
}
