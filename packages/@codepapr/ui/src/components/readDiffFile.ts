import { errorMessage } from '@codepapr/common';
import { invoke } from '@tauri-apps/api/core';
import { isWorktreeRef } from '../utils/codeReview';
import type { getTranslation } from '../utils/i18n';
import { snapshotFileContent, snapshotIndexFileContent } from '../utils/snapshot';
import { isIncompletePreview, type ReadFileResult } from './previewFileCache';

export class DiffReadError extends Error {}

/** Both sides must be complete text. The index is distinct from a branch named INDEX. */
export async function readDiffFile(
  workspacePath: string, path: string, revision: string | null,
  maxBytes: number, t: ReturnType<typeof getTranslation>,
) {
  const tooLarge = () => new DiffReadError(t.previewDiffTooLarge.replace('{limit}', maxBytes.toLocaleString('en-US')));
  let content: string;
  if (revision !== null && isWorktreeRef(revision)) {
    const result = await invoke<ReadFileResult>('read_text_file', { workspacePath, relativePath: path, maxBytes });
    if (!result || isIncompletePreview(result)) throw new DiffReadError(t.previewDiffIncomplete);
    content = result.content;
  } else {
    try {
      content = revision === null
        ? await snapshotIndexFileContent(workspacePath, path, maxBytes)
        : await snapshotFileContent(workspacePath, revision, path, maxBytes);
    } catch (error) {
      const message = errorMessage(error);
      if (message.includes('SNAPSHOT_FILE_TOO_LARGE')) throw tooLarge();
      if (message.includes('SNAPSHOT_BINARY_FILE')) throw new DiffReadError(t.previewDiffBinary);
      throw error;
    }
    // Old hosts ignore maxBytes and return a marker in place of binary data.
    if (/^\[binary file: \d+ bytes, content omitted\]$/.test(content)) throw new DiffReadError(t.previewDiffBinary);
  }
  if (typeof content !== 'string') throw new DiffReadError(t.previewDiffIncomplete);
  if (content.length > maxBytes ||
      (content.length * 3 > maxBytes && new TextEncoder().encode(content).byteLength > maxBytes)) {
    throw tooLarge();
  }
  return content;
}
