import { errorMessage } from '@codepapr/common';
import {
  expandCommandTemplate, getBuiltinPromptCommand, GoalConditionParseError,
  parseGoalCondition, resolveCommandUsage, wrapAskModeCommandTemplate, wrapCommandForSubagent,
  type ParsedSlashInput,
} from '@codepapr/core';
import type { GoalCondition } from '@codepapr/types';
import { invoke } from '@tauri-apps/api/core';
import type { WorkMode } from '../../utils/agentPrompts';
import { getTranslation } from '../../utils/i18n';
import type { TaskModelRoute } from '../../utils/modelRouting';
import {
  loadCommandDefinition, readWorkspaceTextFile, runWorkspaceInlineCommand,
} from '../../utils/projectConfigLoader';
import { toast } from '../toastStore';
import { goalUsage } from './commandHelp';
import { formatAgentError } from './errorFormatting';
import { appendErrorMessage, appendInfoMessage } from './messageMutators';
import type { Settings, StoreGet, StoreSet } from './types';

export interface PreparedCommand {
  input: string;
  goal?: GoalCondition;
  modelHint?: TaskModelRoute['tier'];
  modelOverride?: string;
}

interface Options {
  set: StoreSet;
  get: StoreGet;
  settings: Settings;
  mode: WorkMode;
  isCurrent: () => boolean;
  pendingConfig: () => Promise<void> | undefined;
}

/** A boolean is a final send result. A prepared command still needs the chat
 * runtime. Attachments are appended by the caller after template expansion. */
export async function preparePromptCommand(
  slash: ParsedSlashInput,
  { set, get, settings, mode, isCurrent, pendingConfig }: Options,
): Promise<PreparedCommand | boolean> {
  const name = slash.name.toLowerCase();
  const lang = settings.lang ?? 'zh-CN';
  const t = getTranslation(lang);
  const notice = (text: string, consumed = false) => {
    appendInfoMessage(set, text);
    return consumed;
  };
  if (name === 'goal') {
    if (mode === 'ask') return notice(t.slashGoalAskMode);
    try {
      const goal = parseGoalCondition(slash.args.join(' '));
      return { input: goal.goalText || goal.humanReadable, goal };
    } catch (error) {
      if (error instanceof GoalConditionParseError && !slash.args.join(' ').trim()) {
        return notice(`${t.goalMissingTarget}\n${goalUsage(lang)}`);
      }
      return notice(error instanceof GoalConditionParseError
        ? error.message
        : t.goalParseErrorPrefix.replace('{{error}}', () => errorMessage(error)));
    }
  }

  const workspace = get().workspacePath;
  const custom = workspace ? await loadCommandDefinition(invoke, workspace, slash.name).catch(() => null) : null;
  if (!isCurrent()) return false;
  const command = custom ?? getBuiltinPromptCommand(name);
  if (!command) return notice(t.unknownSlashCommand.replace('{{name}}', () => slash.name), true);
  const args = slash.args.some(value => value.trim()) || !command.defaultArgs
    ? slash.args : command.defaultArgs.split(/\s+/).filter(Boolean);
  if (command.requiresArgs && !args.some(value => value.trim())) {
    const usage = resolveCommandUsage(command, lang) ?? `/${command.name}`;
    return notice(t.slashRequiresArgs.replace('{{name}}', () => command.name).replace('{{usage}}', () => usage));
  }

  const model = command.model?.trim();
  if (model === 'mentor' && (!settings.mentorEnabled || !settings.mentorModel.trim())) {
    return notice(t.slashMentorModelMissing);
  }
  const modelHint = model === 'fast' || model === 'primary' || model === 'mentor' ? model : undefined;
  const delegate = command.agent?.trim();
  if (delegate) {
    const pending = pendingConfig();
    if (pending) await pending;
    if (!isCurrent()) return false;
    if (!get()._agentDefinitions.some(agent => agent.name === delegate && !agent.internal)) {
      return notice(t.slashUnknownAgent.replace('{{agent}}', () => delegate));
    }
  }

  try {
    let skipped = false;
    let input = await expandCommandTemplate(command.template, args, workspace ? {
      readFile: async path => isCurrent() ? readWorkspaceTextFile(invoke, workspace, path) : '',
      runShell: async line => {
        if (!isCurrent()) return '';
        if (mode !== 'ask') return runWorkspaceInlineCommand(invoke, workspace, line);
        skipped = true;
        return '[' + t.slashAskInlineSkipped + ']';
      },
    } : {});
    if (!isCurrent()) return false;
    if (skipped) toast.info(t.slashAskInlineSkipped);
    if (command.mutating && mode === 'ask') input = wrapAskModeCommandTemplate(input, lang);
    if (command.mutating && mode === 'plan') input = t.slashPlanPrompt + '\n\n' + input;
    if (delegate) input = wrapCommandForSubagent(input, delegate, lang);
    return { input, modelHint, modelOverride: modelHint ? undefined : model };
  } catch (error) {
    if (isCurrent()) appendErrorMessage(set, formatAgentError(error, lang));
    return false;
  }
}
