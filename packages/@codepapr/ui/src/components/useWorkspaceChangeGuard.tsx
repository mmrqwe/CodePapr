import { useLayoutEffect, useRef, useState } from 'react';
import { waitForPendingProjectStateSave } from '../utils/projectStorage';
import { flushPendingConversationState, getActiveWorkspaceRevision, getWorkspaceSelectionRevision, useAgentStore } from '../store/agentStore';
import { getTranslation } from '../utils/i18n';
import { compareWorkspacePaths } from '../utils/workspaceIdentity';
import { hasUnsentInput } from './chat/unsentInput';
import { DangerConfirmDialog } from './DangerConfirmDialog';

interface Change {
  destination: string | null;
  proceed: (currentPath?: string) => void;
  revision: number;
  warning: string;
}

/** Only explicit switches and closes discard drafts. Sending into a new
 *  workspace and restoring startup history must never prompt for this. */
export function useWorkspaceChangeGuard() {
  const [pending, setPending] = useState<Change>();
  const t = getTranslation(useAgentStore(state => state.settings.lang));

  const sequence = useRef(0);
  useLayoutEffect(() => () => { sequence.current++; }, []);

  const request = async (destination: string | null, proceed: Change['proceed'], confirmed?: Change) => {
    const ticket = ++sequence.current;
    setPending(undefined);
    const revision = getActiveWorkspaceRevision();
    if (confirmed && confirmed.revision !== revision) return;
    let state = useAgentStore.getState();
    if (destination) {
      const selection = getWorkspaceSelectionRevision();
      const comparison = compareWorkspacePaths(state.workspacePath, destination);
      const same = typeof comparison === 'boolean' ? comparison : await comparison;
      if (ticket !== sequence.current || selection !== getWorkspaceSelectionRevision()) return;
      state = useAgentStore.getState();
      // Keep the known spelling. A second failed probe must not turn a
      // confirmed re-selection into an unconfirmed switch.
      if (same) return proceed(state.workspacePath);
    }
    if (state.workspacePath && (state._saveBaseline.writes.busy || (confirmed && state.isLoading))) {
      // A save in flight may be the first one to report a conflict. Do not
      // act on it if the user picked another project or dismissed the dialog.
      if (confirmed && state.isLoading) await flushPendingConversationState();
      await waitForPendingProjectStateSave(state.workspacePath);
      if (ticket !== sequence.current || revision !== getActiveWorkspaceRevision()) return;
      state = useAgentStore.getState();
    }
    const warning = [
      state.isLoading && t.sessionStopRun, hasUnsentInput(state) && t.projectLoseDraft,
      (state._saveBaseline.writes.errors.getState().size > 0 || state._saveBaseline.hasMetadataErrors)
        && t.projectLoseUnsaved,
    ]
      .filter(Boolean).join(state.settings.lang === 'en' ? ' ' : '');
    if (warning && warning !== confirmed?.warning) {
      setPending({ destination, proceed, revision, warning });
      return;
    }
    proceed();
  };

  const label = pending?.destination ? t.switchProject : t.closeProject;
  const dialog = pending && (
    <DangerConfirmDialog
      title={pending.destination ? label + ' · ' + pending.destination : label}
      warning={pending.warning}
      confirmLabel={label}
      cancelLabel={t.cancel}
      onConfirm={() => request(pending.destination, pending.proceed, pending)}
      onCancel={() => setPending(undefined)}
    />
  );
  return { request, dialog };
}
