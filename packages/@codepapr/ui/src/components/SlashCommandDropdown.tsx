import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  resolveCommandDescription,
  resolveCommandUsage,
  type SlashCommandListItem,
} from '@codepapr/core';
import { listCommandDefinitions } from '../utils/projectConfigLoader';
import { getTranslation, type Lang } from '../utils/i18n';
import { availableCommands } from '../store/internals/commandHelp';

const BUILTINS = availableCommands([]);

/** Load project definitions once per open menu. Switching workspaces or
 *  dismissing the popup must make late responses harmless. */
export function useSlashCommands(workspace: string, open: boolean) {
  const [loaded, setLoaded] = useState<{ workspace: string; items: SlashCommandListItem[] } | null>(null);
  useEffect(() => {
    if (!workspace || !open) {
      setLoaded(null);
      return;
    }
    let cancelled = false;
    void listCommandDefinitions(invoke, workspace)
      .then((custom) => {
        if (!cancelled) setLoaded({ workspace, items: availableCommands(custom) });
      })
      .catch(() => { if (!cancelled) setLoaded(null); });
    return () => { cancelled = true; };
  }, [workspace, open]);
  return loaded?.workspace === workspace ? loaded.items : BUILTINS;
}

interface CommandProps {
  command: SlashCommandListItem;
  lang: Lang;
}

export function CommandOption({ command, lang }: CommandProps) {
  const description = resolveCommandDescription(command, lang);
  return (
    <>
      <span className="max-w-[70%] truncate font-mono text-accent-text">/{command.name}</span>
      {command.source === 'project' && (
        <span className="shrink-0 rounded border border-accent-soft px-1 py-0.5 text-[10px] text-accent-text">
          {getTranslation(lang).slashCommandProjectBadge}
        </span>
      )}
      {description && <span className="min-w-0 flex-1 truncate text-fg-muted">{description}</span>}
    </>
  );
}

export function CommandHelp({ command, lang }: CommandProps) {
  const usage = resolveCommandUsage(command, lang);
  if (!usage && !command.example && !command.agent && !command.model) return null;
  const t = getTranslation(lang);
  return (
    <aside className="ml-2 max-h-[min(240px,35vh)] w-[42%] max-w-[320px] shrink-0 overflow-y-auto break-words rounded-xl border border-line bg-base px-3 py-2 text-xs leading-relaxed text-fg-muted shadow-lg [overflow-wrap:anywhere]">
      <div className="mb-1.5 font-mono text-sm text-accent-text">/{command.name}</div>
      {usage && <p className="whitespace-pre-wrap">{usage}</p>}
      {command.example && !usage?.includes(command.example) && <p className="mt-1 font-mono">{command.example}</p>}
      {command.agent && <p className="mt-1.5 text-accent-text">{t.slashCommandAgent} · {command.agent}</p>}
      {command.model && <p className="text-accent-text">{t.slashCommandModel} · {command.model}</p>}
    </aside>
  );
}
