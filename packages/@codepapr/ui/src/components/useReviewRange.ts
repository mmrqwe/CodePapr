import { useEffect, useState } from 'react';
import { useAgentStore } from '../store/agentStore';
import { fileEntriesFromSnapshotDiffs, isWorktreeRef, type ReviewFileEntry, type ReviewScope } from '../utils/codeReview';
import type { getTranslation } from '../utils/i18n';
import { diffSnapshots } from '../utils/snapshot';
import { readDiffFile } from './readDiffFile';

const MAX_REVIEW_BYTES = 5_000_000;

function reviewError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason ?? ''));
}

/** The caller keys this hook by workspace and range. Only a live side needs re-reading. */
export function useReviewRange(workspacePath: string, { baseRef, headRef }: ReviewScope, t: ReturnType<typeof getTranslation>) {
  const live = isWorktreeRef(baseRef) || isWorktreeRef(headRef);
  const version = useAgentStore(state => live ? state.workspaceMutationVersion : 0);
  const [attempt, setAttempt] = useState(0);
  const [listing, setListing] = useState(false);
  const [files, setFiles] = useState<ReviewFileEntry[] | null>(workspacePath ? null : []);
  const [selected, setSelected] = useState<ReviewFileEntry | null>(null);
  const [loaded, setLoaded] = useState<{ file: ReviewFileEntry; values: [string, string] } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const activeFile = selected ?? files?.[0];

  useEffect(() => {
    if (!workspacePath) return;
    let current = true;
    setListing(true);
    setError(null);
    void Promise.resolve().then(async () => {
      if (!current) return;
      const entries = fileEntriesFromSnapshotDiffs(await diffSnapshots(workspacePath, baseRef, headRef));
      if (!current) return;
      setFiles(entries);
      setLoaded(previous => previous && entries.some(file => file.path === previous.file.path) ? previous : null);
      setSelected(previous => entries.find(file => file.path === previous?.path) ?? entries[0] ?? null);
      setListing(false);
    }).catch(reason => {
      if (!current) return;
      setError(reviewError(reason));
      setFiles(null);
      setSelected(null);
      setLoaded(null);
      setListing(false);
    });
    return () => { current = false; };
  }, [workspacePath, baseRef, headRef, version, attempt]);

  useEffect(() => {
    if (!activeFile || listing) return;
    let current = true;
    const { path, oldPath, status } = activeFile;
    // Missing sides are valid only for additions and deletions.
    Promise.all([
      status === 'added' ? '' : readDiffFile(workspacePath, oldPath ?? path, baseRef, MAX_REVIEW_BYTES, t),
      status === 'deleted' ? '' : readDiffFile(workspacePath, path, headRef, MAX_REVIEW_BYTES, t),
    ]).then(
      values => {
        if (!current) return;
        setError(null);
        setLoaded({ file: activeFile, values });
      },
      reason => {
        if (!current) return;
        setLoaded(null);
        setError(reviewError(reason));
      },
    );
    return () => { current = false; };
  }, [workspacePath, activeFile, baseRef, headRef, listing, t]);

  const selectFile = (file: ReviewFileEntry) => {
    if (file.path === activeFile?.path && !error) return;
    setLoaded(null);
    setError(null);
    setSelected({ ...file });
  };
  const retry = () => activeFile ? selectFile(activeFile) : setAttempt(n => n + 1);
  const content = loaded && activeFile && loaded.file.path === activeFile.path &&
    loaded.file.oldPath === activeFile.oldPath && loaded.file.status === activeFile.status ? loaded.values : null;
  const refreshing = !!content && (listing || loaded?.file !== activeFile);
  return { files, activeFile, content, error, selectFile, retry, refreshing };
}
