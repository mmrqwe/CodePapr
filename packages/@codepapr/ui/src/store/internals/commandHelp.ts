import {
  BUILTIN_PROMPT_COMMANDS,
  mergeSlashCommandList,
  resolveCommandDescription,
  resolveCommandUsage,
  type CommandDefinition,
} from '@codepapr/core';
import { getTranslation, type Lang } from '../../utils/i18n';

const goal = { name: 'goal', template: '' };
const meta = [...['help', 'commands', 'compact', 'undo'].map(name => ({ name, template: '' })), goal];

// The dropdown and /help must apply identical project overrides and reserved names.
export function availableCommands(custom: readonly CommandDefinition[]) {
  return mergeSlashCommandList(meta, BUILTIN_PROMPT_COMMANDS, custom);
}

export function goalUsage(lang?: Lang) {
  return resolveCommandUsage(goal, lang) ?? '/goal';
}

export function formatCommandSummary(command: CommandDefinition, lang?: Lang): string {
  const description = resolveCommandDescription(command, lang);
  return `/${command.name}${description ? `: ${description}` : ''}`;
}

export function buildCommandHelpMessage(
  customCommands: readonly CommandDefinition[],
  lang: Lang = 'zh-CN'
): string {
  const t = getTranslation(lang);
  const available = availableCommands(customCommands);
  const summaries = (source: 'builtin' | 'project') => available
    .filter(command => command.source === source)
    .map(command => formatCommandSummary(command, lang));
  const project = summaries('project');
  return [
    t.commandHelpLocalLabel, t.commandHelpHelp, t.commandHelpCompact, t.commandHelpUndo,
    '', t.commandHelpBuiltinLabel, goalUsage(lang), ...summaries('builtin'),
    '', project.length ? t.commandHelpProjectLabel : t.commandHelpProjectEmpty, ...project,
  ].join('\n');
}
