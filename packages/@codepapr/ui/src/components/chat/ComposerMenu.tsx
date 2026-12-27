import { useLayoutEffect, useMemo, useRef } from 'react';
import type { SlashCommandListItem } from '@codepapr/core';
import { useAgentStore } from '../../store/agentStore';
import type { Lang } from '../../utils/i18n';
import { buildMentionItems, MentionOption, type MentionItem } from '../AtMentionDropdown';
import { CommandHelp, CommandOption, useSlashCommands } from '../SlashCommandDropdown';

export type Suggestion = MentionItem | SlashCommandListItem;
export interface Trigger {
  text: string;
  start: number;
  cursor: number;
  kind: 'command' | 'mention';
  filter: string;
}

export function useSuggestions(trigger: Trigger | null, workspace: string, lang: Lang) {
  const mention = trigger?.kind === 'mention';
  const agents = useAgentStore((state) => mention ? state._agentDefinitions : null);
  const skills = useAgentStore((state) => mention ? state._skillDefinitions : null);
  const mentor = useAgentStore((state) => mention && (state.settings.mentorEnabled ?? true));
  const commands = useSlashCommands(workspace, trigger?.kind === 'command');
  return useMemo((): Suggestion[] => {
    if (!trigger) return [];
    const all = agents && skills ? buildMentionItems(agents, skills, lang, mentor) : commands;
    const query = trigger.filter.toLowerCase();
    if (!query) return all;
    const matches = all.filter((item) => item.name.toLowerCase().includes(query));
    const exact = matches.findIndex((item) => item.name.toLowerCase() === query);
    if (exact > 0) matches.unshift(...matches.splice(exact, 1));
    return matches;
  }, [trigger, agents, skills, lang, mentor, commands]);
}

interface Props {
  items: Suggestion[];
  lang: Lang;
  id: string;
  selected: number;
  onHighlight: (index: number) => void;
  onSelect: (item: Suggestion) => void;
}

export function ComposerMenu({ items, lang, id, selected, onHighlight, onSelect }: Props) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = list.current;
    const item = menu?.children[selected] as HTMLElement | undefined;
    if (!item || !menu) return;
    if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
    }
  }, [items, selected]);
  const current = items[selected];
  if (!current) return null;
  const isCommand = 'source' in current;
  const label = isCommand
    ? lang === 'en' ? 'Commands' : '命令'
    : lang === 'en' ? 'Agents and skills' : 'Agent 和技能';

  return (
    <div
      className="absolute bottom-full left-0 right-0 z-50 mb-2 flex items-end"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div
        id={id} role="listbox" aria-label={label} ref={list}
        className="relative max-h-[min(240px,35vh)] min-w-0 flex-1 overflow-y-auto overscroll-contain rounded-xl border border-line bg-raised py-1 shadow-lg"
      >
        {items.map((item, index) => (
          <div
            key={index} id={id + '-' + index} role="option" aria-selected={index === selected}
            onMouseMove={() => { if (selected !== index) onHighlight(index); }}
            onClick={() => onSelect(item)}
            className={'flex cursor-pointer items-center gap-2 px-3 py-2 text-sm transition-colors ' +
              (index === selected ? 'bg-accent-soft text-fg' : 'text-fg-soft')}
          >
            {'source' in item ? <CommandOption command={item} lang={lang} /> : <MentionOption item={item} />}
          </div>
        ))}
      </div>
      {isCommand && <CommandHelp command={current} lang={lang} />}
    </div>
  );
}
